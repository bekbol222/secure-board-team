import { Router } from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { pool } from "../db/pool.js";
import { requireAuth } from "../middleware/requireAuth.js";

export const fileRouter = Router();

const uploadDir = path.resolve(process.cwd(), "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

const MAX_FILE_SIZE = 5 * 1024 * 1024;

function parsePositiveInt(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;

  const str = String(value).trim();
  if (!/^[1-9]\d*$/.test(str)) return null;

  const num = Number(str);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

const allowedExtensions = new Set([
  ".jpg",
  ".jpeg",
  ".png",
  ".gif",
  ".pdf",
  ".txt"
]);

function decodeOriginalName(rawName: string): string {
  return Buffer.from(rawName, "latin1").toString("utf8");
}

function resolveSafeUploadPath(storedName: string): string | null {
  if (!storedName || path.basename(storedName) !== storedName) {
    return null;
  }

  const base = path.resolve(uploadDir);
  const target = path.resolve(base, storedName);
  const rel = path.relative(base, target);

  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel)) {
    return null;
  }

  return target;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdirSync(uploadDir, { recursive: true });
      cb(null, uploadDir);
    },
    filename: (_req, file, cb) => {
      const decodedName = decodeOriginalName(file.originalname);
      file.originalname = decodedName;
      const extension = path.extname(decodedName).toLowerCase();
      cb(null, `${randomUUID()}${extension}`);
    }
  }),
  limits: {
    fileSize: MAX_FILE_SIZE
  },
  fileFilter: (_req, file, cb) => {
    const decodedName = decodeOriginalName(file.originalname);
    const extension = path.extname(decodedName).toLowerCase();

    if (!allowedExtensions.has(extension)) {
      return cb(new Error("unsupported file extension"));
    }

    cb(null, true);
  }
});

const uploadSingle = (req: any, res: any, next: any) => {
  upload.single("file")(req, res, (err: unknown) => {
    if (err instanceof multer.MulterError) {
      if (err.code === "LIMIT_FILE_SIZE") {
        return res.status(413).json({ message: "file too large (maximum 5 MB)" });
      }

      return res.status(400).json({ message: "file upload failed" });
    }

    if (err) {
      return res.status(400).json({ message: "file upload failed" });
    }

    next();
  });
};

async function removeFileQuietly(filePath: string | undefined): Promise<void> {
  if (!filePath) return;
  await fs.promises.unlink(filePath).catch(() => {});
}

// R14-1..R14-4 + R14-8 (requireAuth & post ownership check)
fileRouter.post("/upload", requireAuth, uploadSingle, async (req, res, next) => {
  const user = req.session.user!;
  const file = req.file;

  if (!file) {
    return res.status(400).json({ message: "no file" });
  }

  try {
    const postId = parsePositiveInt(req.body.postId);

    if (!postId) {
      await removeFileQuietly(file.path);
      return res.status(400).json({ message: "invalid postId" });
    }

    const [postRows]: any = await pool.execute(
      `SELECT id, user_id FROM posts WHERE id = ?`,
      [postId]
    );

    if (postRows.length === 0) {
      await removeFileQuietly(file.path);
      return res.status(404).json({ message: "post not found" });
    }

    if (postRows[0].user_id !== user.id && user.role !== "ADMIN") {
      await removeFileQuietly(file.path);
      return res.status(403).json({ message: "forbidden" });
    }

    await pool.execute(
      `INSERT INTO attachments(post_id, user_id, original_name, stored_name, mime_type, size)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [postId, user.id, file.originalname, file.filename, file.mimetype, file.size]
    );

    return res.json({
      message: "uploaded",
      file: {
        originalName: file.originalname,
        storedName: file.filename,
        mimeType: file.mimetype,
        size: file.size
      }
    });
  } catch (err) {
    await removeFileQuietly(file.path);
    return next(err);
  }
});

// R14-5, R14-6, R14-7: Authenticated download with DB lookup, path traversal protection, and forced attachment
fileRouter.get("/download", requireAuth, async (req, res, next) => {
  try {
    if (typeof req.query.name !== "string" || !req.query.name.trim()) {
      return res.status(400).json({ message: "invalid file name" });
    }

    const requestedName = req.query.name.trim();

    if (path.basename(requestedName) !== requestedName) {
      return res.status(404).json({ message: "file not found" });
    }

    const [rows]: any = await pool.execute(
      `SELECT a.original_name, a.stored_name, p.id AS post_id
       FROM attachments a
       JOIN posts p ON a.post_id = p.id
       WHERE a.stored_name = ?`,
      [requestedName]
    );

    if (rows.length === 0) {
      return res.status(404).json({ message: "file not found" });
    }

    const attachment = rows[0];
    const targetPath = resolveSafeUploadPath(attachment.stored_name);

    if (!targetPath || !fs.existsSync(targetPath)) {
      return res.status(404).json({ message: "file not found" });
    }

    return res.download(targetPath, attachment.original_name, (err) => {
      if (err && !res.headersSent) {
        return next(err);
      }
    });
  } catch (err) {
    return next(err);
  }
});