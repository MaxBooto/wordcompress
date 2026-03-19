import { useState, useEffect } from "react";
import JSZip from "jszip";
import axios from "axios";
import "./App.css";

export default function App() {
  const [files, setFiles] = useState([]);
  const [loading, setLoading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [dragActive, setDragActive] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  // URL du backend (Render). Défaut local pour dev.
  const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || "http://localhost:5000";

  // Thème – protégé contre erreurs (matchMedia absent, localStorage bloqué, etc.)
  const [isDarkMode, setIsDarkMode] = useState(() => {
    try {
      const saved = localStorage.getItem("theme");
      if (saved) return saved === "dark";

      if (typeof window !== "undefined" && window.matchMedia) {
        return window.matchMedia("(prefers-color-scheme: dark)").matches;
      }
      return false;
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      document.documentElement.setAttribute("data-theme", isDarkMode ? "dark" : "light");
      localStorage.setItem("theme", isDarkMode ? "dark" : "light");
    } catch (err) {
      console.warn("Impossible d'appliquer le thème", err);
    }
  }, [isDarkMode]);

  const toggleTheme = () => setIsDarkMode((prev) => !prev);

  // Ajout fichiers – max 5, évite doublons par nom
  const addFiles = (selectedFiles) => {
    if (!selectedFiles?.length) return;

    setFiles((prev) => {
      const names = new Set(prev.map((f) => f.name));
      let nextId = prev.length ? Math.max(...prev.map((f) => f.id || 0)) + 1 : 1;

      const toAdd = Array.from(selectedFiles)
        .filter((f) => f.name.toLowerCase().endsWith(".docx"))
        .filter((f) => !names.has(f.name))
        .map((f) => ({
          id: nextId++,
          file: f,
          name: f.name,
          originalSize: f.size,
          status: "pending", // pending | done | error
          compressedSize: null,
          blob: null,
          error: null,
        }));

      return [...prev, ...toAdd].slice(0, 5);
    });

    setErrorMsg("");
  };

  const handleFileChange = (e) => {
    addFiles(e.target?.files || e.dataTransfer?.files);
  };

  const handleDrag = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(e.type === "dragenter" || e.type === "dragover");
  };

  const handleDrop = (e) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    if (e.dataTransfer?.files?.length) {
      handleFileChange(e);
    }
  };

  const removeFile = (id) => {
    setFiles((prev) => prev.filter((f) => f.id !== id));
  };

  const formatSize = (bytes) => {
    if (!bytes) return "—";
    const units = ["o", "Ko", "Mo"];
    let size = bytes;
    let unitIndex = 0;
    while (size >= 1024 && unitIndex < 2) {
      size /= 1024;
      unitIndex++;
    }
    return size.toFixed(unitIndex === 0 ? 0 : 2) + " " + units[unitIndex];
  };

  // Compression DOCX "entièrement navigateur"
  // - JSZip pour dézipper / rezipper le .docx
  // - Canvas pour redimensionner / réencoder les images
  const MAX_DOCX_SIZE_BYTES = 6 * 1024 * 1024;
  const DOCX_MIME =
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

  const getExt = (name) => {
    const dot = name.lastIndexOf(".");
    if (dot < 0) return "";
    return name.slice(dot).toLowerCase();
  };

  const getMimeFromExt = (ext) => {
    switch (ext) {
      case ".jpg":
      case ".jpeg":
        return "image/jpeg";
      case ".png":
        return "image/png";
      case ".gif":
        return "image/gif";
      // Browser decode for bmp/tiff is not consistent: on tentera quand même,
      // sinon on laissera l'image originale.
      case ".bmp":
        return "image/bmp";
      case ".tiff":
        return "image/tiff";
      default:
        return "application/octet-stream";
    }
  };

  const decodeImage = async (uint8, mimeType) => {
    const blob = new Blob([uint8], { type: mimeType });

    if (typeof createImageBitmap === "function") {
      // ImageBitmap a width/height, et peut être fermé après usage.
      return await createImageBitmap(blob);
    }

    return await new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = (e) => {
        URL.revokeObjectURL(url);
        reject(e);
      };
      img.src = url;
    });
  };

  const encodeImage = async (image, { maxWidth, outputType, quality }) => {
    const sourceW = image.width;
    const sourceH = image.height;

    // withoutEnlargement: on ne dépasse pas la taille originale
    const scale = sourceW > maxWidth ? maxWidth / sourceW : 1;
    const targetW = Math.max(1, Math.round(sourceW * scale));
    const targetH = Math.max(1, Math.round(sourceH * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;

    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas non supporté");

    // Fond blanc pour JPEG (sinon pixels transparents -> noir)
    if (outputType === "image/jpeg") {
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);

    const outBlob = await new Promise((resolve, reject) => {
      canvas.toBlob(
        (b) => {
          if (!b) reject(new Error("Impossible de générer l'image compressée"));
          else resolve(b);
        },
        outputType,
        quality
      );
    });

    const arrayBuffer = await outBlob.arrayBuffer();
    return new Uint8Array(arrayBuffer);
  };

  const compressDocxBuffer = async (arrayBuffer, { mode }) => {
    const zip = await JSZip.loadAsync(arrayBuffer);

    const mediaEntries = Object.entries(zip.files).filter(([name, entry]) => {
      if (!name.startsWith("word/media/")) return false;
      if (!entry || entry.dir) return false;
      const ext = getExt(name);
      return [
        ".jpg",
        ".jpeg",
        ".png",
        ".gif",
        ".bmp",
        ".tiff",
      ].includes(ext);
    });

    for (const [entryName, entry] of mediaEntries) {
      const ext = getExt(entryName);
      const originalBytes = await entry.async("uint8array");
      const mimeType = getMimeFromExt(ext);

      let image;
      try {
        image = await decodeImage(originalBytes, mimeType);
      } catch (e) {
        console.warn(`Image non décodable (${entryName}) -> skip`, e);
        continue;
      }

      try {
        if (mode === "aggressive") {
          // Objectif: JPEG plus compressé (équivalent sharp: quality 35)
          const compressedBytes = await encodeImage(image, {
            maxWidth: 1200,
            outputType: "image/jpeg",
            quality: 0.35,
          });
          zip.file(entryName, compressedBytes, { binary: true });
        } else {
          // mode safe
          const isPng = ext === ".png";
          const compressedBytes = await encodeImage(image, {
            maxWidth: 1600,
            outputType: isPng ? "image/png" : "image/jpeg",
            quality: isPng ? undefined : 0.5,
          });

          // Comme dans ton backend: on remplace seulement si c'est plus petit
          if (compressedBytes.byteLength < originalBytes.byteLength) {
            zip.file(entryName, compressedBytes, { binary: true });
          }
        }
      } finally {
        // Libère ImageBitmap si dispo
        if (image && typeof image.close === "function") image.close();
      }
    }

    return await zip.generateAsync({ type: "arraybuffer" });
  };

  const compressFiles = async () => {
    try {
      if (files.length === 0) {
        setErrorMsg("Aucun fichier sélectionné");
        return;
      }

      setLoading(true);
      setErrorMsg("");
      setProgress(5);

      const formData = new FormData();
      const mapping = {}; // id → index dans la requête

      files.forEach((item, idx) => {
        if (item.status !== "done") {
          formData.append("files", item.file);
          mapping[item.id] = idx;
        }
      });

      if (!formData.has("files")) {
        setErrorMsg("Tous les fichiers sont déjà compressés");
        setLoading(false);
        return;
      }

      const res = await axios.post(`${API_BASE_URL}/compress`, formData, {
        headers: { "Content-Type": "multipart/form-data" },
        onUploadProgress: (e) => {
          if (e.total) {
            const pct = Math.round((e.loaded * 100) / e.total);
            setProgress(Math.min(92, pct));
          }
        },
      });

      setProgress(100);
      const results = res.data.results || [];

      setFiles((prev) =>
        prev.map((item) => {
          const sentIndex = mapping[item.id];
          if (sentIndex === undefined) return item;

          const result = results[sentIndex];
          if (!result?.success) {
            return {
              ...item,
              status: "error",
              error: result?.error || "Échec de la compression",
            };
          }

          let blob = null;
          try {
            const byteChars = atob(result.dataBase64);
            const byteNumbers = new Uint8Array(byteChars.length);
            for (let i = 0; i < byteChars.length; i++) {
              byteNumbers[i] = byteChars.charCodeAt(i);
            }
            blob = new Blob([byteNumbers], {
              type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            });
          } catch (decodeErr) {
            console.error("Erreur décodage base64", decodeErr);
            return { ...item, status: "error", error: "Fichier corrompu après compression" };
          }

          return {
            ...item,
            compressedSize: result.compressedSize,
            blob,
            status: "done",
            error: null,
          };
        })
      );
    } catch (err) {
      console.error("Erreur axios / compression", err);
      setErrorMsg("Impossible de contacter le serveur ou erreur pendant la compression");
    } finally {
      setTimeout(() => setLoading(false), 800);
    }
  };

  const downloadFile = (blob, name) => {
    if (!blob) return;
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `compressé_${name}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="container">
      <header className="header">
        <h1>Docx Compressor</h1>
        <button className="theme-toggle" onClick={toggleTheme} aria-label="Changer le thème">
          {isDarkMode ? "☀️" : "🌙"}
        </button>
      </header>

      <p className="subtitle">Compressez vos fichiers Word (.docx)</p>

      <div
        className={`drop-zone ${dragActive ? "dragover" : ""}`}
        onDragEnter={handleDrag}
        onDragOver={handleDrag}
        onDragLeave={handleDrag}
        onDrop={handleDrop}
      >
        <input
          type="file"
          accept=".docx"
          multiple
          onChange={handleFileChange}
          disabled={loading || files.length >= 5}
        />
        <div className="plus-icon">+</div>
        <p>Déposer ou sélectionner jusqu'à 5 fichiers</p>
        <p className="limit">{files.length} / 5</p>
      </div>

      {files.length > 0 && (
        <div className="files-list">
          {files.map((file) => (
            <div key={file.id} className="file-item">
              <div className="file-info">
                <strong>{file.name}</strong>
                <div className="sizes">
                  Avant : {formatSize(file.originalSize)}
                  {file.compressedSize !== null && (
                    <> → Après : {formatSize(file.compressedSize)}</>
                  )}
                </div>
                {file.status === "done" && <span className="status success">Compressé</span>}
                {file.status === "error" && <span className="status error">Erreur</span>}
                {file.error && <div className="error-text small">{file.error}</div>}
              </div>

              <div className="file-actions">
                {file.blob && (
                  <button
                    className="btn btn-download"
                    onClick={() => downloadFile(file.blob, file.name)}
                  >
                    Télécharger
                  </button>
                )}
                <button
                  className="btn btn-delete"
                  onClick={() => removeFile(file.id)}
                  disabled={loading}
                >
                  ×
                </button>
              </div>
            </div>
          ))}
        </div>
      )}

      <button
        className="main-btn"
        onClick={compressFiles}
        disabled={loading || files.length === 0}
      >
        {loading ? "Compression..." : "Compresser les fichiers"}
      </button>

      {loading && (
        <div className="progress-container">
          <div className="progress-bar" style={{ width: `${progress}%` }} />
        </div>
      )}

      {errorMsg && <p className="error">{errorMsg}</p>}
    </div>
  );
}