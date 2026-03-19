const express = require("express");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const AdmZip = require("adm-zip");
const sharp = require("sharp");
const cors = require("cors");

const app = express();

// Backend déployé sur Render : utiliser le port fourni par Render
const PORT = process.env.PORT || 5000;

// Endpoint simple pour les health checks
app.get("/health", (req, res) => {
  res.status(200).json({ status: "ok" });
});

app.use(
  cors({
    origin: true, // autoriser l'origine du navigateur (Firebase/Render/etc.)
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["Content-Type"],
  })
);

app.options("/compress", (req, res) => {
  // CORS preflight : renvoyer l'origine si elle est fournie
  if (req.headers.origin) res.setHeader("Access-Control-Allow-Origin", req.headers.origin);
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  res.status(204).end();
});

app.use(express.json());


const upload = multer({
  // Render/Cloud : on doit écrire dans un dossier existant
  dest: (() => {
    const uploadDir = path.join(__dirname, "uploads");
    if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
    return uploadDir;
  })(),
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
          // Force le format JPEG (meilleure compression)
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
  const files = req.files;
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

app.listen(PORT, () => {
  console.log(`🚀 Backend DOCX Compressor prêt sur http://localhost:${PORT}`);
});