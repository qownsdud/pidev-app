import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { getAllowedRoots, getAttachmentsDir } from "./conversationStore.ts";

export interface AttachmentItem {
  id: string;
  name: string;
  ext: string;
  size: number;
  fullPath: string;
  root: string;
  relPath: string;
  inWorkspace: boolean;
  isImage: boolean;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".bmp", ".ico"]);
const OFFICE_EXTS = new Set([".docx", ".xlsx", ".pptx", ".odt"]);

function sanitizeFileName(name: string): string {
  const base = path.basename(String(name || "attachment")).replace(/[\x00-\x1f<>:"/\\|?*]+/g, "_");
  return base || "attachment";
}

function isInsideDir(targetPath: string, rootDir?: string | null): boolean {
  if (!targetPath || !rootDir) return false;
  try {
    const rt = fs.realpathSync(targetPath);
    const rr = fs.realpathSync(rootDir);
    return rt === rr || rt.startsWith(rr + path.sep);
  } catch {
    return false;
  }
}

export function resolveViewerRootAndRel(
  fullPath: string,
  preferredRoots: Array<string | null | undefined> = []
): { root: string; relPath: string; fullPath: string } {
  let realFull: string;
  try {
    realFull = fs.realpathSync(fullPath);
  } catch {
    realFull = path.resolve(fullPath);
  }
  const candidates = [...preferredRoots.filter(Boolean) as string[], ...getAllowedRoots()];
  for (const r of candidates) {
    try {
      if (!fs.existsSync(r)) continue;
      const rr = fs.realpathSync(r);
      if (realFull === rr || realFull.startsWith(rr + path.sep)) {
        return {
          root: rr,
          relPath: path.relative(rr, realFull).replace(/\\/g, "/"),
          fullPath: realFull,
        };
      }
    } catch {
      // ignore
    }
  }
  const dir = path.dirname(realFull);
  return {
    root: dir,
    relPath: path.basename(realFull),
    fullPath: realFull,
  };
}

export function registerLocalAttachment(params: {
  sourcePath: string;
  conversationId?: string | null;
  projectRoot?: string | null;
  cwd?: string | null;
}): AttachmentItem {
  const { sourcePath, conversationId = null, projectRoot = null, cwd = null } = params;
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    throw new Error(`첨부 파일을 찾을 수 없습니다: ${sourcePath}`);
  }
  const realSrc = fs.realpathSync(sourcePath);
  const stat = fs.statSync(realSrc);
  if (!stat.isFile()) {
    throw new Error(`파일만 첨부할 수 있습니다 (디렉터리 불가): ${sourcePath}`);
  }
  if (stat.size > 50 * 1024 * 1024) {
    throw new Error(`첨부 파일 크기는 최대 50MB까지 지원됩니다 (${path.basename(realSrc)})`);
  }

  const inWorkspace = isInsideDir(realSrc, projectRoot) || isInsideDir(realSrc, cwd);
  let storedPath = realSrc;
  if (!inWorkspace) {
    const destDir = getAttachmentsDir(conversationId);
    const prefix = crypto.randomBytes(4).toString("hex");
    const safeName = sanitizeFileName(path.basename(realSrc));
    storedPath = path.join(destDir, `${prefix}-${safeName}`);
    fs.copyFileSync(realSrc, storedPath);
  }

  const ext = path.extname(storedPath).toLowerCase();
  const viewerInfo = resolveViewerRootAndRel(storedPath, [projectRoot, cwd]);

  return {
    id: `att-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    name: path.basename(realSrc),
    ext,
    size: stat.size,
    fullPath: viewerInfo.fullPath,
    root: viewerInfo.root,
    relPath: viewerInfo.relPath,
    inWorkspace,
    isImage: IMAGE_EXTS.has(ext),
  };
}

export function saveUploadedAttachment(params: {
  buffer: Buffer;
  fileName: string;
  conversationId?: string | null;
  projectRoot?: string | null;
  cwd?: string | null;
}): AttachmentItem {
  const { buffer, fileName, conversationId = null, projectRoot = null, cwd = null } = params;
  if (buffer.length > 50 * 1024 * 1024) {
    throw new Error(`첨부 파일 크기는 최대 50MB까지 지원됩니다 (${fileName})`);
  }
  const destDir = getAttachmentsDir(conversationId);
  const prefix = crypto.randomBytes(4).toString("hex");
  const safeName = sanitizeFileName(fileName);
  const storedPath = path.join(destDir, `${prefix}-${safeName}`);
  fs.writeFileSync(storedPath, buffer);

  const ext = path.extname(storedPath).toLowerCase();
  const viewerInfo = resolveViewerRootAndRel(storedPath, [projectRoot, cwd]);

  return {
    id: `att-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
    name: safeName,
    ext,
    size: buffer.length,
    fullPath: viewerInfo.fullPath,
    root: viewerInfo.root,
    relPath: viewerInfo.relPath,
    inWorkspace: false,
    isImage: IMAGE_EXTS.has(ext),
  };
}

function extractPdfText(fullPath: string): string {
  try {
    const r = spawnSync("pdftotext", ["-layout", fullPath, "-"], {
      encoding: "utf8",
      timeout: 12_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  } catch {
    // fallback below
  }
  try {
    const py = spawnSync(
      "python3",
      [
        "-c",
        `import sys
p = sys.argv[1]
try:
    import fitz
    doc = fitz.open(p)
    print("\\n\\n".join(page.get_text() for page in doc))
    sys.exit(0)
except Exception:
    pass
try:
    from pypdf import PdfReader
    r = PdfReader(p)
    print("\\n\\n".join((page.extract_text() or "") for page in r.pages))
except Exception:
    pass`,
        fullPath,
      ],
      { encoding: "utf8", timeout: 12_000, maxBuffer: 10 * 1024 * 1024 }
    );
    if (py.status === 0 && py.stdout.trim()) return py.stdout.trim();
  } catch {
    // ignore
  }
  return "";
}

function extractOfficeText(fullPath: string): string {
  try {
    const pyScript = `
import sys, zipfile, xml.etree.ElementTree as ET
p = sys.argv[1]
ext = p.lower().rsplit(".", 1)[-1]
out = []
def strip_ns(tag): return tag.split("}", 1)[-1] if "}" in tag else tag
with zipfile.ZipFile(p, "r") as z:
    names = z.namelist()
    if ext == "docx" and "word/document.xml" in names:
        root = ET.fromstring(z.read("word/document.xml"))
        for elem in root.iter():
            if strip_ns(elem.tag) == "p":
                ts = [n.text for n in elem.iter() if strip_ns(n.tag) == "t" and n.text]
                if ts: out.append("".join(ts))
    elif ext == "pptx":
        for idx, s in enumerate(sorted([n for n in names if n.startswith("ppt/slides/slide") and n.endswith(".xml")]), 1):
            root = ET.fromstring(z.read(s))
            ts = [n.text for n in root.iter() if strip_ns(n.tag) == "t" and n.text]
            if ts: out.append(f"[Slide {idx}]\\n" + " ".join(ts))
    elif ext == "odt" and "content.xml" in names:
        root = ET.fromstring(z.read("content.xml"))
        out.extend([t.strip() for t in root.itertext() if t and t.strip()])
print("\\n".join(out))
`;
    const r = spawnSync("python3", ["-c", pyScript, fullPath], {
      encoding: "utf8",
      timeout: 12_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    if (r.status === 0 && r.stdout.trim()) return r.stdout.trim();
  } catch {
    // ignore
  }
  return "";
}

export function formatTranscriptUserMessage(
  userMessage: string,
  attachments: AttachmentItem[] = []
): {
  transcriptText: string;
  externalAttachmentPromptSection: string;
} {
  if (!attachments.length) {
    return { transcriptText: userMessage, externalAttachmentPromptSection: "" };
  }

  const metaHeader = attachments.map((a) => ({
    name: a.name,
    ext: a.ext,
    size: a.size,
    fullPath: a.fullPath,
    root: a.root,
    relPath: a.relPath,
    isImage: Boolean(a.isImage),
  }));

  const externalBlocks: string[] = [];
  for (const att of attachments) {
    if (att.inWorkspace && !att.isImage && !OFFICE_EXTS.has(att.ext) && att.ext !== ".pdf") {
      // Already included directly via 3-Bucket ContextPackager!
      continue;
    }
    if (!fs.existsSync(att.fullPath)) continue;
    const ext = (att.ext || path.extname(att.fullPath)).toLowerCase();

    if (ext === ".pdf") {
      const txt = extractPdfText(att.fullPath).slice(0, 60_000);
      externalBlocks.push(
        `<attached_file name="${att.name}" type="pdf">\n${txt || "(텍스트 추출 불가 PDF)"}\n</attached_file>`
      );
    } else if (OFFICE_EXTS.has(ext)) {
      const txt = extractOfficeText(att.fullPath).slice(0, 60_000);
      externalBlocks.push(
        `<attached_file name="${att.name}" type="office">\n${txt || "(텍스트 추출 불가 문서)"}\n</attached_file>`
      );
    } else if (IMAGE_EXTS.has(ext) && ext !== ".svg") {
      externalBlocks.push(
        `<attached_image name="${att.name}" path="${att.fullPath}" note="이미지 파일입니다 (웹 제미나이 멀티모달 분석이 필요하면 브라우저에 직접 드래그 가능)" />`
      );
    } else {
      try {
        const buf = fs.readFileSync(att.fullPath);
        const isBin = buf.subarray(0, Math.min(buf.length, 4096)).includes(0);
        if (!isBin) {
          externalBlocks.push(
            `<attached_file name="${att.name}">\n${buf.toString("utf8").slice(0, 120_000)}\n</attached_file>`
          );
        }
      } catch {
        // ignore
      }
    }
  }

  const marker = `<!-- pidev-attachments: ${JSON.stringify(metaHeader)} -->`;
  const body = userMessage || "첨부한 파일을 확인해 주세요.";
  const transcriptText = `${marker}\n${body}`;

  return {
    transcriptText,
    externalAttachmentPromptSection:
      externalBlocks.length > 0 ? `# Attached External Files\n\n${externalBlocks.join("\n\n")}` : "",
  };
}
