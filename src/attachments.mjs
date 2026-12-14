import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { getAttachmentsDir, getAllowedRoots } from "./store.mjs";

const NATIVE_IMAGE_MIMES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const OFFICE_EXTS = new Set([".docx", ".xlsx", ".pptx", ".odt"]);

const MEDIA_MIMES = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska",
};

function sanitizeFileName(name) {
  const base = path.basename(String(name || "attachment")).replace(/[\x00-\x1f<>:"/\\|?*]+/g, "_");
  return base || "attachment";
}

function isInsideDir(targetPath, rootDir) {
  if (!targetPath || !rootDir) return false;
  try {
    const rt = fs.realpathSync(targetPath);
    const rr = fs.realpathSync(rootDir);
    return rt === rr || rt.startsWith(rr + path.sep);
  } catch {
    return false;
  }
}

export function resolveViewerRootAndRel(fullPath, preferredRoots = []) {
  let realFull;
  try {
    realFull = fs.realpathSync(fullPath);
  } catch {
    realFull = path.resolve(fullPath);
  }
  const candidates = [...preferredRoots.filter(Boolean), ...getAllowedRoots()];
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
    } catch {}
  }
  const dir = path.dirname(realFull);
  return {
    root: dir,
    relPath: path.basename(realFull),
    fullPath: realFull,
  };
}

export function registerLocalAttachment({
  sourcePath,
  conversationId = null,
  projectRoot = null,
  cwd = null,
}) {
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    throw new Error(`첨부 파일을 찾을 수 없습니다: ${sourcePath}`);
  }
  const realSrc = fs.realpathSync(sourcePath);
  const stat = fs.statSync(realSrc);
  if (!stat.isFile()) {
    throw new Error(`파일만 첨부할 수 있습니다 (디렉토리 불가): ${sourcePath}`);
  }
  const maxBytes = 50 * 1024 * 1024;
  if (stat.size > maxBytes) {
    throw new Error(`첨부 파일 크기는 최대 50MB까지 지원됩니다 (${path.basename(realSrc)})`);
  }

  const inWorkspace =
    isInsideDir(realSrc, projectRoot) || isInsideDir(realSrc, cwd);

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
    isImage: Boolean(NATIVE_IMAGE_MIMES[ext]) || ext === ".svg" || ext === ".bmp" || ext === ".ico",
  };
}

export function saveUploadedAttachment({
  buffer,
  fileName,
  conversationId = null,
  projectRoot = null,
  cwd = null,
}) {
  const maxBytes = 50 * 1024 * 1024;
  if (buffer.length > maxBytes) {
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
    isImage: Boolean(NATIVE_IMAGE_MIMES[ext]) || ext === ".svg" || ext === ".bmp" || ext === ".ico",
  };
}

function extractPdfContent(fullPath) {
  let text = "";
  const images = [];

  try {
    const r = spawnSync("pdftotext", ["-layout", fullPath, "-"], {
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 10 * 1024 * 1024,
    });
    if (r.status === 0 && r.stdout) {
      text = r.stdout.trim();
    }
  } catch {}

  if (!text) {
    // Fallback via python pypdf / fitz if installed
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
        { encoding: "utf8", timeout: 15000, maxBuffer: 10 * 1024 * 1024 }
      );
      if (py.status === 0 && py.stdout) text = py.stdout.trim();
    } catch {}
  }

  // If scanned / image-heavy PDF (very little extractable text), render up to first 3 pages via pdftoppm
  if (text.length < 80) {
    const tmpPrefix = path.join(
      getAttachmentsDir("pdf-cache"),
      `pdf-${crypto.randomBytes(4).toString("hex")}`
    );
    try {
      const r = spawnSync("pdftoppm", ["-png", "-r", "144", "-f", "1", "-l", "3", fullPath, tmpPrefix], {
        timeout: 20000,
      });
      if (r.status === 0) {
        const dir = path.dirname(tmpPrefix);
        const base = path.basename(tmpPrefix);
        const generated = fs
          .readdirSync(dir)
          .filter((f) => f.startsWith(base) && f.endsWith(".png"))
          .sort();
        for (const f of generated.slice(0, 3)) {
          const p = path.join(dir, f);
          const buf = fs.readFileSync(p);
          if (buf.length <= 8 * 1024 * 1024) {
            images.push({
              type: "image",
              mimeType: "image/png",
              data: buf.toString("base64"),
            });
          }
          try {
            fs.unlinkSync(p);
          } catch {}
        }
      }
    } catch {}
  }

  return { text, images };
}

function extractOfficeText(fullPath) {
  try {
    const pyScript = `
import sys, zipfile, xml.etree.ElementTree as ET

p = sys.argv[1]
ext = p.lower().rsplit(".", 1)[-1]
out = []

def strip_ns(tag):
    return tag.split("}", 1)[-1] if "}" in tag else tag

with zipfile.ZipFile(p, "r") as z:
    names = z.namelist()
    if ext == "docx" and "word/document.xml" in names:
        root = ET.fromstring(z.read("word/document.xml"))
        paras = []
        for elem in root.iter():
            t = strip_ns(elem.tag)
            if t == "p":
                texts = [n.text for n in elem.iter() if strip_ns(n.tag) == "t" and n.text]
                if texts:
                    paras.append("".join(texts))
        out.append("\\n".join(paras))
    elif ext == "pptx":
        slides = sorted([n for n in names if n.startswith("ppt/slides/slide") and n.endswith(".xml")])
        for idx, s in enumerate(slides, 1):
            root = ET.fromstring(z.read(s))
            texts = [n.text for n in root.iter() if strip_ns(n.tag) == "t" and n.text]
            if texts:
                out.append(f"[Slide {idx}]\\n" + " ".join(texts))
    elif ext == "xlsx":
        shared = []
        if "xl/sharedStrings.xml" in names:
            sroot = ET.fromstring(z.read("xl/sharedStrings.xml"))
            for si in sroot.iter():
                if strip_ns(si.tag) == "si":
                    shared.append("".join(n.text for n in si.iter() if strip_ns(n.tag) == "t" and n.text))
        sheets = sorted([n for n in names if n.startswith("xl/worksheets/sheet") and n.endswith(".xml")])
        for idx, sh in enumerate(sheets, 1):
            root = ET.fromstring(z.read(sh))
            rows = []
            for row in root.iter():
                if strip_ns(row.tag) == "row":
                    vals = []
                    for c in row:
                        if strip_ns(c.tag) != "c":
                            continue
                        ctype = c.attrib.get("t", "")
                        v = ""
                        for ch in c:
                            if strip_ns(ch.tag) == "v" and ch.text is not None:
                                v = ch.text
                            elif strip_ns(ch.tag) == "is":
                                v = "".join(n.text for n in ch.iter() if strip_ns(n.tag) == "t" and n.text)
                        if ctype == "s" and v.isdigit() and int(v) < len(shared):
                            v = shared[int(v)]
                        vals.append(v)
                    if any(vals):
                        rows.append("\\t".join(vals))
            if rows:
                out.append(f"[Sheet {idx}]\\n" + "\\n".join(rows[:300]))
    elif ext == "odt" and "content.xml" in names:
        root = ET.fromstring(z.read("content.xml"))
        texts = [t.strip() for t in root.itertext() if t and t.strip()]
        out.append("\\n".join(texts))

print("\\n\\n".join(out))
`;
    const r = spawnSync("python3", ["-c", pyScript, fullPath], {
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 10 * 1024 * 1024,
    });
    if (r.status === 0 && r.stdout) return r.stdout.trim();
  } catch {}
  return "";
}

function convertBmpOrIcoToPngBase64(fullPath) {
  try {
    const py = spawnSync(
      "python3",
      [
        "-c",
        `import sys, base64, io
from PIL import Image
im = Image.open(sys.argv[1])
buf = io.BytesIO()
im.save(buf, format="PNG")
print(base64.b64encode(buf.getvalue()).decode("ascii"))`,
        fullPath,
      ],
      { encoding: "utf8", timeout: 10000, maxBuffer: 15 * 1024 * 1024 }
    );
    if (py.status === 0 && py.stdout.trim()) return py.stdout.trim();
  } catch {}
  return null;
}

export function buildPromptWithAttachments(userMessage, attachments = []) {
  if (!Array.isArray(attachments) || attachments.length === 0) {
    return { promptText: userMessage, images: [] };
  }

  const images = [];
  const blocks = [];
  const metaHeader = attachments.map((a) => ({
    name: a.name,
    ext: a.ext,
    size: a.size,
    fullPath: a.fullPath,
    root: a.root,
    relPath: a.relPath,
    isImage: Boolean(a.isImage),
  }));

  for (const att of attachments) {
    const fullPath = att.fullPath;
    if (!fullPath || !fs.existsSync(fullPath)) {
      blocks.push(`<attached_file name="${att.name}" status="missing" />`);
      continue;
    }
    const stat = fs.statSync(fullPath);
    const ext = (att.ext || path.extname(fullPath)).toLowerCase();

    // 1. Native multimodal images (PNG, JPEG, GIF, WEBP)
    if (NATIVE_IMAGE_MIMES[ext] && stat.size <= 15 * 1024 * 1024) {
      const b64 = fs.readFileSync(fullPath).toString("base64");
      images.push({
        type: "image",
        mimeType: NATIVE_IMAGE_MIMES[ext],
        data: b64,
      });
      blocks.push(
        `<attached_image name="${att.name}" path="${fullPath}" mime="${NATIVE_IMAGE_MIMES[ext]}" size="${stat.size}">이미지가 멀티모달 입력으로 첨부되었습니다.</attached_image>`
      );
      continue;
    }

    // 1b. BMP/ICO -> try PNG conversion if PIL available, else pass path
    if ((ext === ".bmp" || ext === ".ico") && stat.size <= 10 * 1024 * 1024) {
      const converted = convertBmpOrIcoToPngBase64(fullPath);
      if (converted) {
        images.push({ type: "image", mimeType: "image/png", data: converted });
        blocks.push(
          `<attached_image name="${att.name}" path="${fullPath}" mime="image/png" size="${stat.size}">이미지가 PNG로 변환되어 멀티모달 입력으로 첨부되었습니다.</attached_image>`
        );
        continue;
      }
    }

    // 2. PDF
    if (ext === ".pdf") {
      const { text, images: pdfImages } = extractPdfContent(fullPath);
      for (const img of pdfImages) images.push(img);
      const maxChars = 60000;
      const clipped =
        text.length > maxChars
          ? text.slice(0, maxChars) + `\n\n... (총 ${text.length}자 중 앞 ${maxChars}자 표시. 전체 파일 경로: ${fullPath})`
          : text;
      blocks.push(
        `<attached_file name="${att.name}" path="${fullPath}" type="application/pdf" size="${stat.size}">\n${
          clipped || "(추출된 텍스트 없음 — 페이지 이미지가 첨부되었거나 원본 경로에서 직접 도구를 사용해 분석하세요)"
        }\n</attached_file>`
      );
      continue;
    }

    // 3. Office documents (.docx, .xlsx, .pptx, .odt)
    if (OFFICE_EXTS.has(ext)) {
      const text = extractOfficeText(fullPath);
      const maxChars = 60000;
      const clipped =
        text.length > maxChars
          ? text.slice(0, maxChars) + `\n\n... (총 ${text.length}자 중 앞 ${maxChars}자 표시. 원본 경로: ${fullPath})`
          : text;
      blocks.push(
        `<attached_file name="${att.name}" path="${fullPath}" type="office-document" size="${stat.size}">\n${
          clipped || `(텍스트 자동 추출 결과 없음 — 원본 경로 ${fullPath} 를 python3 등으로 직접 읽어 분석하세요)`
        }\n</attached_file>`
      );
      continue;
    }

    // 4. Audio / Video
    if (MEDIA_MIMES[ext]) {
      blocks.push(
        `<attached_file name="${att.name}" path="${fullPath}" mime="${MEDIA_MIMES[ext]}" size="${stat.size}">미디어 파일이 첨부되었습니다. 필요 시 로컬 도구(ffprobe/ffmpeg/python 등)로 경로(${fullPath})를 분석할 수 있습니다.</attached_file>`
      );
      continue;
    }

    // 5. Generic text / code / markdown / JSON / CSV / SVG / XML / YAML / binary sniff
    const inlineLimit = 64 * 1024;
    const fd = fs.openSync(fullPath, "r");
    const sampleSize = Math.min(stat.size, inlineLimit);
    const buf = Buffer.alloc(sampleSize);
    const bytesRead = fs.readSync(fd, buf, 0, sampleSize, 0);
    fs.closeSync(fd);
    const slice = buf.subarray(0, bytesRead);
    const isBinary = slice.subarray(0, Math.min(slice.length, 4096)).includes(0);

    if (isBinary) {
      blocks.push(
        `<attached_file name="${att.name}" path="${fullPath}" type="binary" size="${stat.size}">바이너리 파일입니다. 로컬 경로(${fullPath})에서 적절한 도구로 확인하세요.</attached_file>`
      );
    } else if (stat.size <= inlineLimit) {
      blocks.push(
        `<attached_file name="${att.name}" path="${fullPath}" size="${stat.size}">\n${slice.toString("utf8")}\n</attached_file>`
      );
    } else {
      const preview = slice.subarray(0, 12 * 1024).toString("utf8");
      blocks.push(
        `<attached_file name="${att.name}" path="${fullPath}" size="${stat.size}" truncated="true">\n${preview}\n\n... (파일 크기 ${stat.size} bytes — 전체 내용은 read 도구로 ${fullPath} 경로를 직접 읽으세요)\n</attached_file>`
      );
    }
  }

  // Embed compact machine-readable header comment so history reload can render attachment chips cleanly
  const marker = `<!-- pidev-attachments: ${JSON.stringify(metaHeader)} -->`;
  const bodyPart = userMessage ? `\n\n${userMessage}` : "\n\n첨부한 파일을 확인해 주세요.";
  const promptText = `${marker}\n${blocks.join("\n\n")}${bodyPart}`;

  return { promptText, images };
}
