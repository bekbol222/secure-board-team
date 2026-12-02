
import { Router } from "express";
import multer from "multer";
import path from "node:path";
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { pool } from "../db/pool.js";

export const fileRouter = Router();

const uploadDir = path.join(process.cwd(), "uploads");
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

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      fs.mkdirSync(uploadDir, { recursive: true });
      cb(null, uploadDir);
    },
   filename: (_req, file, cb) => {
  const extension = path.extname(file.originalname).toLowerCase();
  cb(null, `${randomUUID()}${extension}`);

    }
  }),
  limits: {
    fileSize: MAX_FILE_SIZE
  },
  fileFilter: (_req, file, cb) => {
    const extension = path.extname(file.originalname).toLowerCase();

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

fileRouter.post("/upload", uploadSingle, async (req, res) => {
  const user = req.session.user as any;
  const file = req.file;

  if (!file) {
    return res.status(400).json({ message: "no file" });
  }

  const postId = parsePositiveInt(req.body.postId);

  if (!postId) {
    return res.status(400).json({ message: "invalid postId" });
  }

  await pool.execute(
    `INSERT INTO attachments(post_id, user_id, original_name, stored_name, mime_type, size)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [postId, user?.id ?? 1, file.originalname, file.filename, file.mimetype, file.size]
  );

res.json({
  message: "uploaded",
  file: {
    originalName: file.originalname,
    storedName: file.filename,
    mimeType: file.mimetype,
    size: file.size
  }
});
});

fileRouter.get("/download", (req, res) => {
  if (req.query.name !== undefined && typeof req.query.name !== "string") {
    return res.status(400).json({ message: "invalid file name" });
  }

  const name = String(req.query.name ?? "");
  const target = path.join(uploadDir, name);

  res.sendFile(target);
});
