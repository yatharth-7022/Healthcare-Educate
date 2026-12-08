import type {
  PracticeMcqQuestion,
  RichNode,
  StemBlock,
  WorkedSolution,
} from "@shared/models/practice";
import { createQuestionSetSchema, issueMessage } from "@shared/schema";
import { createRichConverter, elementChildren } from "./htmlToRich";
import { EQUATION_MARKER_RE, IMAGE_SRC_PREFIX, readDocx, type DocxImage } from "./readDocx";

/**
 * Reads one question set from a Word document laid out as:
 *
 *   title / subtitle
 *   Stimulus                          (text, pictures with "Figure 1." captions, tables)
 *   Question 1                        (question text, then options "A." "B." ...)
 *     Worked solution                 (Strategy, bold step headings, "Answer: B - ...", Eliminations)
 *   Additional Information (Questions 3–5)      (becomes a tab that unlocks at question 3)
 *   Question 2 ...
 *
 * Problems that would lose or break content are `errors` (the set can't be created); things the
 * admin should look at are `warnings`.
 */

export type ImportedSet = {
  title: string;
  stem: StemBlock[];
  questions: PracticeMcqQuestion[];
  images: DocxImage[];
  warnings: string[];
  errors: string[];
};

const STEM_RE = /^(stimulus|stem|passage)\s*:?$/i;
const QUESTION_RE = /^question\s+(\d+)\s*[:.]?$/i;
const ADDITIONAL_RE = /^additional information\b\s*(?:\((.*)\))?\s*:?$/i;
const SOLUTION_RE = /^worked solutions?\s*:?$/i;
const OPTION_RE = /^\s*([A-H])\s*[.)]\s+/;
const ANSWER_RE = /^\s*(?:correct\s+)?answer\s*[:\-–—]\s*/i;
const STRATEGY_RE = /^strategy\s*:?$/i;
const ELIMINATIONS_RE = /^eliminations?\s*:?$/i;
const CAPTION_RE = /^(figure|scheme|table|diagram|graph)\s*\d+/i;
const LETTERS = "ABCDEFGH";

const SUPERSCRIPT: Record<string, string> = {
  "0": "⁰", "1": "¹", "2": "²", "3": "³", "4": "⁴", "5": "⁵", "6": "⁶", "7": "⁷", "8": "⁸", "9": "⁹",
  "+": "⁺", "-": "⁻", "−": "⁻", t: "ᵗ", n: "ⁿ",
};
const SUBSCRIPT: Record<string, string> = {
  "0": "₀", "1": "₁", "2": "₂", "3": "₃", "4": "₄", "5": "₅", "6": "₆", "7": "₇", "8": "₈", "9": "₉",
  "+": "₊", "-": "₋", "−": "₋",
};

/** Plain text for places that can't hold formatting (titles, captions): keeps ¹³C, LH⁺, CH₃. */
function plainText(el: any): string {
  if (el.nodeType === 3) return String(el.nodeValue).replace(EQUATION_MARKER_RE, "");
  const map = el.localName === "sup" ? SUPERSCRIPT : el.localName === "sub" ? SUBSCRIPT : null;
  let text = "";
  for (let node = el.firstChild; node; node = node.nextSibling) text += plainText(node);
  return map ? Array.from(text).map((c) => map[c] ?? c).join("") : text;
}

const textOf = (el: any): string => String(el.textContent ?? "").replace(/\s+/g, " ").trim();

/** A paragraph typed entirely in bold: how step headings are written. */
function isBoldLine(el: any): boolean {
  if (el.localName !== "p") return false;
  const bold = (Array.from(el.getElementsByTagName("strong") as any) as any[]).map((s) => s.textContent).join("");
  const all = textOf(el).replace(/\s/g, "");
  return all.length > 0 && bold.replace(/\s/g, "").length >= all.length;
}

const imagesIn = (el: any): any[] =>
  el.localName === "img" ? [el] : (Array.from(el.getElementsByTagName("img") as any) as any[]);

/** Removes the first `count` characters of the text in these nodes (an "A." or "Answer:" label). */
function stripPrefix(nodes: RichNode[], count: number): RichNode[] {
  let left = count;
  const out: RichNode[] = [];
  for (const node of nodes) {
    if (left > 0 && node.type === "text") {
      const cut = Math.min(left, node.text!.length);
      left -= cut;
      if (cut < node.text!.length) out.push({ ...node, text: node.text!.slice(cut) });
    } else {
      out.push(node);
    }
  }
  if (out[0]?.type === "text") {
    const text = out[0].text!.replace(/^\s+/, "");
    if (text) out[0] = { ...out[0], text };
    else out.shift();
  }
  return out;
}

const withoutBold = (nodes: RichNode[]): RichNode[] =>
  nodes.map((node) =>
    node.marks ? { ...node, marks: node.marks.filter((mark) => mark.type !== "bold") } : node,
  );

type Section =
  | { kind: "stem"; elements: any[] }
  | { kind: "additional"; range: string; elements: any[] }
  | { kind: "question"; number: number; elements: any[] };

export async function parseQuestionDoc(data: ArrayBuffer, fileName: string): Promise<ImportedSet> {
  const content = await readDocx(data);
  const rich = createRichConverter(content.equations);
  const warnings = [...content.warnings];
  const errors: string[] = [];

  // ---------------------------------------------------------------- split into sections
  const front: any[] = [];
  const sections: Section[] = [];
  for (const el of content.blocks) {
    const text = textOf(el);
    const question = text.match(QUESTION_RE);
    const additional = text.match(ADDITIONAL_RE);
    if (STEM_RE.test(text)) {
      if (sections.some((s) => s.kind === "stem")) {
        errors.push("The file has more than one Stimulus. Put each question set in its own Word file.");
      }
      sections.push({ kind: "stem", elements: [] });
    } else if (question) {
      sections.push({ kind: "question", number: Number(question[1]), elements: [] });
    } else if (additional) {
      sections.push({ kind: "additional", range: additional[1] ?? "", elements: [] });
    } else if (sections.length) {
      sections[sections.length - 1].elements.push(el);
    } else if (text || imagesIn(el).length) {
      front.push(el);
    }
  }

  // ---------------------------------------------------------------- title
  const byClass = (name: string) => front.find((el) => el.getAttribute("class") === name);
  const heading = byClass("subtitle") ?? byClass("title") ?? front[front.length - 1];
  const title = (heading && plainText(heading).trim()) || fileName.replace(/\.docx$/i, "");
  const ignored = front.filter((el) => el !== heading && el.getAttribute("class") !== "title");
  if (ignored.length) {
    warnings.push(`Text above the Stimulus heading was not imported: "${textOf(ignored[0]).slice(0, 60)}"`);
  }

  // ---------------------------------------------------------------- stem and tabs
  const stemBlocks = (elements: any[]): StemBlock[] => {
    const blocks: StemBlock[] = [];
    let text: RichNode[] = [];
    const flush = () => {
      if (text.length) blocks.push({ type: "text", value: rich.doc(text) });
      text = [];
    };

    for (let i = 0; i < elements.length; i++) {
      const el = elements[i];
      const images = imagesIn(el);
      // A picture on its own line becomes an image block, with the "Figure n." line below as caption.
      if (el.localName === "p" && images.length === 1 && !textOf(el)) {
        flush();
        const next = elements[i + 1];
        const caption = next && CAPTION_RE.test(textOf(next)) ? plainText(next).trim() : undefined;
        blocks.push({
          type: "image",
          url: images[0].getAttribute("src"),
          alt: images[0].getAttribute("alt") ?? "",
          ...(caption ? { caption } : {}),
        });
        if (caption) i++;
        continue;
      }
      text.push(...rich.block(el));
    }
    flush();
    return blocks;
  };

  const stem: StemBlock[] = [];
  const stemSection = sections.find((s) => s.kind === "stem");
  if (!stemSection) errors.push('No "Stimulus" heading found.');
  else stem.push(...stemBlocks(stemSection.elements));

  const additional = sections.filter((s): s is Extract<Section, { kind: "additional" }> => s.kind === "additional");
  for (const section of additional) {
    const numbers = section.range.match(/\d+/g)?.map(Number) ?? [];
    const following = sections.slice(sections.indexOf(section) + 1).find((s) => s.kind === "question");
    const unlockAt = numbers[0] ?? (following as { number?: number } | undefined)?.number ?? 1;
    // Short, because several of these sit side by side in the tab bar.
    stem.push({
      type: "tab",
      title:
        additional.length > 1 && numbers.length
          ? `Additional Info (Q${numbers.length > 1 ? `${numbers[0]}–${numbers[numbers.length - 1]}` : numbers[0]})`
          : "Additional Information",
      revealAtQuestion: unlockAt,
    });
    stem.push(...stemBlocks(section.elements));
  }

  // ---------------------------------------------------------------- questions
  const questionSections = sections.filter((s): s is Extract<Section, { kind: "question" }> => s.kind === "question");
  if (!questionSections.length) errors.push('No "Question 1" heading found.');

  const questions = questionSections.map((section, index): PracticeMcqQuestion => {
    const name = `Question ${section.number}`;
    if (section.number !== index + 1) {
      warnings.push(`${name} is number ${index + 1} in the file. Check no question is missing.`);
    }

    const solutionAt = section.elements.findIndex((el) => SOLUTION_RE.test(textOf(el)));
    const body = solutionAt === -1 ? section.elements : section.elements.slice(0, solutionAt);

    // Options: lines starting "A." / "B)", or else Word's automatic lettered list.
    const prompt: any[] = [];
    const options: RichNode[][] = [];
    for (const el of body) {
      const match = el.localName === "p" ? textOf(el).match(OPTION_RE) : null;
      if (match && match[1] === LETTERS[options.length]) {
        const raw = String(el.textContent).match(OPTION_RE)![0].length;
        options.push(rich.paragraphs(stripPrefix(rich.inline(el), raw)));
      } else if (options.length) {
        options[options.length - 1].push(...rich.block(el));
      } else {
        prompt.push(el);
      }
    }
    const last = prompt[prompt.length - 1];
    if (!options.length && last && (last.localName === "ol" || last.localName === "ul")) {
      prompt.pop();
      for (const li of elementChildren(last)) options.push(rich.paragraphs(rich.inline(li)));
    }

    if (!prompt.length) errors.push(`${name}: no question text.`);
    if (options.length < 2) errors.push(`${name}: fewer than two options found. Start each one with "A.", "B." and so on.`);

    const solution =
      solutionAt === -1 ? null : parseSolution(section.elements.slice(solutionAt + 1), name, options.length);
    if (!solution) warnings.push(`${name}: no worked solution.`);

    // The correct option comes from the "Answer: X" line.
    const answerLine = solution?.letter ?? body.map(textOf).find((t) => ANSWER_RE.test(t))?.replace(ANSWER_RE, "")[0];
    const correct = answerLine ? LETTERS.indexOf(answerLine.toUpperCase()) : -1;
    if (correct < 0 || correct >= options.length) {
      errors.push(`${name}: correct answer not found. Add a line like "Answer: B" in its worked solution.`);
    }

    return {
      id: `q${index + 1}`,
      prompt: rich.doc(prompt.flatMap((el) => rich.block(el))),
      options: options.map((nodes) => rich.doc(nodes)),
      correctOptionIndex: Math.max(correct, 0),
      ...(solution ? { workedSolution: solution.solution } : {}),
    };
  });

  function parseSolution(elements: any[], name: string, optionCount: number) {
    type Part = { heading: RichNode[] | null; nodes: RichNode[] };
    const strategy: RichNode[] = [];
    const steps: Part[] = [];
    const answer: RichNode[] = [];
    const eliminations: NonNullable<WorkedSolution["eliminations"]> = [];
    let answerIndex: number | undefined;
    let letter: string | undefined;
    let mode: "strategy" | "step" | "eliminations" = "step";

    for (const el of elements) {
      const text = textOf(el);
      if (STRATEGY_RE.test(text)) {
        mode = "strategy";
      } else if (ELIMINATIONS_RE.test(text)) {
        mode = "eliminations";
      } else if (el.localName === "p" && ANSWER_RE.test(text)) {
        const raw = String(el.textContent).match(ANSWER_RE)![0].length;
        answer.push(...rich.paragraphs(withoutBold(stripPrefix(rich.inline(el), raw))));
        letter = text.replace(ANSWER_RE, "").match(/^([A-H])\b/i)?.[1];
        answerIndex = steps.length;
        mode = "step";
      } else if (mode === "eliminations" && (el.localName === "ul" || el.localName === "ol" || el.localName === "p")) {
        const items = el.localName === "p" ? [el] : elementChildren(el);
        for (const li of items) {
          // "C (ONO2) treats ..." -> option C, reason "(ONO2) treats ..."
          const match = String(li.textContent).match(/^\s*([A-H])\b\s*[.):\-–—]?\s*/);
          if (!match) {
            warnings.push(`${name}: an elimination line doesn't start with an option letter and was skipped: "${textOf(li).slice(0, 50)}"`);
            continue;
          }
          const reason = rich.paragraphs(withoutBold(stripPrefix(rich.inline(li), match[0].length)));
          if (LETTERS.indexOf(match[1]) >= optionCount) warnings.push(`${name}: elimination for ${match[1]}, which is not an option.`);
          if (reason.length) eliminations.push({ option: match[1], reason: rich.doc(reason) });
        }
      } else if (isBoldLine(el)) {
        mode = "step";
        steps.push({ heading: rich.paragraphs(withoutBold(rich.inline(el))), nodes: [] });
      } else if (mode === "strategy") {
        strategy.push(...rich.block(el));
      } else {
        if (!steps.length) steps.push({ heading: null, nodes: [] });
        steps[steps.length - 1].nodes.push(...rich.block(el));
      }
    }

    // The editor needs text in both the heading and the body of every step.
    const built = steps.map((step, i) => {
      const heading: RichNode[] = step.heading ?? [{ type: "paragraph", content: [{ type: "text", text: `Step ${i + 1}` }] }];
      const nodes = step.nodes.length ? step.nodes : heading;
      if (!step.nodes.length) warnings.push(`${name}: a solution heading has no text under it.`);
      return { heading: rich.doc(heading), body: rich.doc(nodes) };
    });

    if (!answer.length) return null;
    const solution: WorkedSolution = {
      ...(strategy.length ? { strategy: rich.doc(strategy) } : {}),
      steps: built,
      ...(eliminations.length ? { eliminations } : {}),
      answer: rich.doc(answer),
      ...(answerIndex !== undefined && answerIndex < built.length ? { answerIndex } : {}),
    };
    return { solution, letter };
  }

  const set: ImportedSet = { title, stem, questions, images: content.images, warnings, errors };

  content.images.forEach((image, i) => {
    if (!/^image\/(png|jpe?g|gif|webp)$/.test(image.contentType)) {
      errors.push(`Picture ${i + 1} is a format browsers can't show (${image.contentType}). Insert it into Word as PNG or JPEG.`);
    }
  });

  // Same rules the server applies on save, so "Create" can't fail on content afterwards.
  if (!errors.length) {
    const check = createQuestionSetSchema.safeParse({
      categoryId: "check",
      subcategoryId: "check",
      ...withImageUrls(set, content.images.map((_, i) => `https://example.invalid/${i}`)),
    });
    if (!check.success) {
      for (const issue of check.error.issues.slice(0, 5)) errors.push(`${issue.path.join(" › ")}: ${issueMessage(issue)}`);
    }
  }

  return set;
}

/** The set's content with each picture placeholder replaced by `urls[n]`. */
export function withImageUrls(set: ImportedSet, urls: string[]) {
  const replace = <T,>(value: T): T => {
    if (typeof value === "string") {
      return (value.startsWith(IMAGE_SRC_PREFIX) ? urls[Number(value.slice(IMAGE_SRC_PREFIX.length))] : value) as T;
    }
    if (Array.isArray(value)) return value.map(replace) as T;
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, replace(v)])) as T;
    }
    return value;
  };
  return { title: set.title, stem: replace(set.stem), questions: replace(set.questions) };
}
