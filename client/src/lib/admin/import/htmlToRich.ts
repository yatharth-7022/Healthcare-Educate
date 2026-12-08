import type { RichDoc, RichMark, RichNode } from "@shared/models/practice";
import { EQUATION_MARKER_RE, IMAGE_SRC_PREFIX, type DocxEquation } from "./readDocx";

/** Turns the HTML elements read from a Word file into the editor's rich-text format. */

const MARKS: Record<string, string> = {
  strong: "bold",
  em: "italic",
  u: "underline",
  s: "strike",
  sup: "superscript",
  sub: "subscript",
};

function childNodes(el: any): any[] {
  const out: any[] = [];
  for (let node = el.firstChild; node; node = node.nextSibling) out.push(node);
  return out;
}

export function elementChildren(el: any): any[] {
  return childNodes(el).filter((node) => node.nodeType === 1);
}

function imageNode(el: any): RichNode {
  return {
    type: "qbImage",
    attrs: { src: el.getAttribute("src"), alt: el.getAttribute("alt") ?? "", width: null, align: "center" },
  };
}

export function createRichConverter(equations: DocxEquation[]) {
  /** Inline content of some nodes. Images come back in the list and are split out by `paragraphs`. */
  const inlineNodes = (nodes: any[], marks: RichMark[] = []): RichNode[] => {
    const out: RichNode[] = [];
    const pushText = (value: string) => {
      if (value) out.push(marks.length ? { type: "text", text: value, marks } : { type: "text", text: value });
    };

    for (const node of nodes) {
      if (node.nodeType === 3) {
        const parts = String(node.nodeValue).split(EQUATION_MARKER_RE);
        parts.forEach((part, i) => {
          if (i % 2 === 0) pushText(part);
          else out.push({ type: "mathInline", attrs: { latex: equations[Number(part)].latex } });
        });
        continue;
      }
      if (node.nodeType !== 1) continue;
      const tag = node.localName;
      if (tag === "br") out.push({ type: "hardBreak" });
      else if (tag === "img") out.push(imageNode(node));
      else if (MARKS[tag]) out.push(...inlineNodes(childNodes(node), [...marks, { type: MARKS[tag] }]));
      else out.push(...inlineNodes(childNodes(node), marks));
    }
    return out;
  };

  const inline = (el: any): RichNode[] => inlineNodes(childNodes(el));

  const paragraphs = (content: RichNode[]): RichNode[] => {
    const out: RichNode[] = [];
    let line: RichNode[] = [];
    const flush = () => {
      if (line.some((node) => node.type !== "hardBreak" && (node.type !== "text" || node.text!.trim()))) {
        out.push({ type: "paragraph", content: line });
      }
      line = [];
    };

    for (const node of content) {
      if (node.type === "qbImage") {
        flush();
        out.push(node);
      } else {
        line.push(node);
      }
    }
    flush();

    // A paragraph holding nothing but one display equation becomes an equation on its own line.
    return out.map((node) => {
      const only = node.content?.filter((c) => c.type !== "text" || c.text!.trim());
      if (node.type === "paragraph" && only?.length === 1 && only[0].type === "mathInline") {
        const latex = only[0].attrs!.latex as string;
        if (equations.some((e) => e.display && e.latex === latex)) return { type: "mathBlock", attrs: { latex } };
      }
      return node;
    });
  };

  const listItem = (li: any): RichNode => {
    const isList = (node: any) => node.localName === "ul" || node.localName === "ol";
    const nodes = childNodes(li);
    const content = paragraphs(inlineNodes(nodes.filter((node) => !isList(node))));
    for (const list of nodes.filter(isList)) content.push(...block(list));
    if (content.length === 0) content.push({ type: "paragraph" });
    return { type: "listItem", content };
  };

  const cell = (el: any, type: "tableCell" | "tableHeader"): RichNode => {
    const content = elementChildren(el).flatMap((child) => block(child));
    const attrs: Record<string, unknown> = {};
    for (const name of ["colspan", "rowspan"]) {
      const value = Number(el.getAttribute(name));
      if (value > 1) attrs[name] = value;
    }
    return {
      type,
      ...(Object.keys(attrs).length ? { attrs } : {}),
      content: content.length ? content : [{ type: "paragraph" }],
    };
  };

  const block = (el: any): RichNode[] => {
    const tag = el.localName;
    if (tag === "ul" || tag === "ol") {
      return [{ type: tag === "ul" ? "bulletList" : "orderedList", content: elementChildren(el).map(listItem) }];
    }
    if (tag === "table") {
      const rows: any[] = Array.from(el.getElementsByTagName("tr") as any);
      return [
        {
          type: "table",
          content: rows.map((row) => ({
            type: "tableRow",
            content: elementChildren(row).map((c) => cell(c, c.localName === "th" ? "tableHeader" : "tableCell")),
          })),
        },
      ];
    }
    if (tag === "img") return [imageNode(el)];
    return paragraphs(inline(el));
  };

  /** Word paragraphs are spaced apart; the editor's default is no gap, so ask for one. */
  const doc = (nodes: RichNode[]): RichDoc => ({
    type: "doc",
    content: nodes.map((node, i) =>
      node.type === "paragraph" && i < nodes.length - 1 ? { ...node, attrs: { spaceAfter: "0.5" } } : node,
    ),
  });

  return { inline, paragraphs, block, doc };
}
