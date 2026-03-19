const functions = require("firebase-functions");
const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const AdmZip = require("adm-zip");
const sharp = require("sharp");
const cors = require("cors");

const app = express();

// CORS : autoriser ton domaine Firebase + localhost pour le dev
const allowedOrigins = [
  "http://localhost:5173",
  "https://<wordcompress>.web.app",       // remplace <TON_PROJET> par le nom Firebase
  "https://<wordcompress>.firebaseapp.com"
];

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(new Error("Not allowed by CORS"));
      }
    },
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type"],
  })
);

// Pré-vol CORS
app.options("/compress", (req, res) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.status(200).end();
});

app.use(express.json());

// IMPORTANT : dans Cloud Functions, on doit écrire dans /tmp
const upload = multer({
  dest: "/tmp/uploads/",
  limits: { fileSize: 300 * 1024 * 1024 },
});

const MAX_SIZE = 6 * 1024 * 1024;

async function compressAggressive(zip) {
  const entries = zip.getEntries();
  const promises = [];

  for (const entry of entries) {
    if (!entry.entryName.startsWith("word/media/")) continue;

    const ext = path.extname(entry.entryName).toLowerCase();
    if (![".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tiff"].includes(ext)) continue;

    const originalBuffer = entry.getData();

    promises.push(
      sharp(originalBuffer)
        .resize({ width: 1200, withoutEnlargement: true })
        .jpeg({ quality: 35, mozjpeg: true })
        .toBuffer()
        .then((compressed) => {
          zip.updateFile(entry.entryName, compressed);
        })
        .catch((err) => {
          console.error(`Erreur sharp (agressif) sur ${entry.entryName}:`, err);
        })
    );
  }

  await Promise.all(promises);
}

async function compressSafe(zip) {
  const entries = zip.getEntries();
  const promises = [];

  for (const entry of entries) {
    if (!entry.entryName.startsWith("word/media/")) continue;

    const ext = path.extname(entry.entryName).toLowerCase();
    if (![".jpg", ".jpeg", ".png", ".gif", ".bmp", ".tiff"].includes(ext)) continue;

    const originalBuffer = entry.getData();

    let processor = sharp(originalBuffer).resize({
      width: 1600,
      withoutEnlargement: true,
    });

    let compressedBuffer;
    if (ext === ".png") {
      compressedBuffer = await processor.png({ compressionLevel: 9 }).toBuffer();
    } else {
      compressedBuffer = await processor.jpeg({ quality: 50 }).toBuffer();
    }

    if (compressedBuffer.length < originalBuffer.length) {
      zip.updateFile(entry.entryName, compressedBuffer);
    }
  }

  await Promise.all(promises);
}

app.post("/compress", upload.array("files", 5), async (req, res) => {
  const files = req.files || [];
  const results = [];

  for (const file of files) {
    const inputPath = file.path;

    try {
      let zip = new AdmZip(inputPath);

      await compressAggressive(zip);

      let outputPath = inputPath + "_aggressive.docx";
      zip.writeZip(outputPath);
      let finalSize = fs.statSync(outputPath).size;

      let finalBuffer;

      if (finalSize <= MAX_SIZE) {
        finalBuffer = fs.readFileSync(outputPath);
      } else {
        fs.unlinkSync(outputPath);
        zip = new AdmZip(inputPath);
        await compressSafe(zip);
        outputPath = inputPath + "_safe.docx";
        zip.writeZip(outputPath);
        finalBuffer = fs.readFileSync(outputPath);
        finalSize = fs.statSync(outputPath).size;
      }

      results.push({
        originalName: file.originalname,
        originalSize: file.size,
        compressedSize: finalSize,
        dataBase64: finalBuffer.toString("base64"),
        success: true,
      });

      fs.unlinkSync(inputPath);
      fs.unlinkSync(outputPath);
    } catch (err) {
      console.error(`Erreur globale sur ${file.originalname}:`, err);
      results.push({
        originalName: file.originalname,
        originalSize: file.size,
        error: "Échec de la compression",
        success: false,
      });

      if (fs.existsSync(inputPath)) fs.unlinkSync(inputPath);
    }
  }

  res.json({ results });
});

// On exporte Express comme Cloud Function HTTP
exports.api = functions.region("europe-west1").runWith({
  memory: "1GiB",
  timeoutSeconds: 540,
}).https.onRequest(app);