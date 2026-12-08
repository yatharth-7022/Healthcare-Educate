import JSZip from "jszip";
import mammoth from "mammoth";
import { DOMParser, XMLSerializer } from "@xmldom/xmldom";
import { ommlToLatex } from "./omml";

/** An equation lifted out of the document; its place in the text is marked by `equationMarker`. */
export type DocxEquation = { latex: string; display: boolean };
export type DocxImage = { contentType: string; base64: string };

export type DocxContent = {
  /** Top-level HTML elements of the document, in order. */
  blocks: any[];
  equations: DocxEquation[];
  images: DocxImage[];
  warnings: string[];
};

export const IMAGE_SRC_PREFIX = "import-image:";
/** Private-use characters, so a marker can never collide with typed text. */
export const EQUATION_MARKER_RE = /(\d+)/g;
const equationMarker = (index: number) => `${index}`;

const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const MATH_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math";

const STYLE_MAP = [
  "u => u",
  "p[style-name='Title'] => p.title:fresh",
  "p[style-name='Subtitle'] => p.subtitle:fresh",
];

/**
 * Mammoth drops Word equations, so each one is first swapped for a text marker and kept aside as
 * LaTeX.
 */
function extractEquations(xml: string, warnings: string[]) {
  const document = new DOMParser().parseFromString(xml, "text/xml") as any;
  const equations: DocxEquation[] = [];
  const unknown = new Set<string>();

  const markerRun = (marker: string) => {
    const run = document.createElementNS(WORD_NS, "w:r");
    const text = document.createElementNS(WORD_NS, "w:t");
    text.appendChild(document.createTextNode(marker));
    run.appendChild(text);
    return run;
  };

  const maths: any[] = Array.from(document.getElementsByTagNameNS(MATH_NS, "oMath") as any);
  for (const math of maths) {
    const latex = ommlToLatex(math, (name) => unknown.add(name));
    const parent = math.parentNode;
    const display = parent.localName === "oMathPara";
    if (latex) {
      equations.push({ latex, display });
      parent.insertBefore(markerRun(equationMarker(equations.length - 1)), math);
    }
    parent.removeChild(math);
  }

  const wrappers: any[] = Array.from(document.getElementsByTagNameNS(MATH_NS, "oMathPara") as any);
  for (const wrapper of wrappers) {
    const runs: any[] = Array.from(wrapper.getElementsByTagNameNS(WORD_NS, "r") as any);
    for (const run of runs) wrapper.parentNode.insertBefore(run, wrapper);
    wrapper.parentNode.removeChild(wrapper);
  }

  if (unknown.size > 0) {
    warnings.push(`Some equation parts may not have converted correctly (${Array.from(unknown).join(", ")}). Check the equations.`);
  }

  return { xml: new XMLSerializer().serializeToString(document), equations };
}

export async function readDocx(data: ArrayBuffer): Promise<DocxContent> {
  const warnings: string[] = [];

  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(data);
  } catch {
    throw new Error("This file could not be opened. Save it as a Word .docx file and try again.");
  }
  const documentFile = zip.file("word/document.xml");
  if (!documentFile) throw new Error("This is not a Word .docx file.");

  const original = await documentFile.async("string");
  if (/<c:chart\b/.test(original)) {
    warnings.push("The document has a Word chart, which can't be imported. Paste it into Word as a picture instead.");
  }
  const { xml, equations } = extractEquations(original, warnings);
  zip.file("word/document.xml", xml);
  const prepared = await zip.generateAsync({ type: "arraybuffer" });

  const images: DocxImage[] = [];
  // The browser build of mammoth reads `arrayBuffer`; the Node build (tests, scripts) reads `buffer`.
  const input = typeof window === "undefined" ? { buffer: Buffer.from(prepared) } : { arrayBuffer: prepared };
  const result = await mammoth.convertToHtml(input as any, {
    styleMap: STYLE_MAP,
    convertImage: mammoth.images.imgElement(async (image) => {
      const base64 = await image.read("base64");
      images.push({ contentType: image.contentType, base64 });
      return { src: `${IMAGE_SRC_PREFIX}${images.length - 1}` };
    }),
  });

  for (const message of result.messages) {
    if (/Unrecognised (paragraph|run) style/.test(message.message)) continue;
    warnings.push(`Word reader: ${message.message}`);
  }

  const html = new DOMParser().parseFromString(`<root>${result.value}</root>`, "text/xml") as any;
  const blocks: any[] = [];
  for (let node = html.documentElement.firstChild; node; node = node.nextSibling) {
    if (node.nodeType === 1) blocks.push(node);
  }

  return { blocks, equations, images, warnings };
}
