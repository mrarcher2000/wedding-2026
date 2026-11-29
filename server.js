// ---------------------------------------------------------------------------
// Small server.
//
// - Serves the static site (index.html, styles.css, etc.)
// - POST /api/rsvp   — receives an RSVP from the form, stores it in MySQL
//                      (the source of truth), then best-effort relays a copy
//                      to Formspree so you still get an email notification.
// - GET  /api/rsvps  — protected by ADMIN_PASSWORD; reads the guest list
//                      back out of MySQL for the hidden admin page.
// - /api/gallery/*   — photo & video gallery backed by Cloudflare R2
//                      (see the gallery section further down).
//
// Why store in our own DB instead of just using Formspree: Formspree's free
// plan can receive submissions but has no API to read them back (that needs
// a paid plan). MySQL gives you a real, queryable copy for free — Formspree
// stays in the loop purely for the email notification.
//
// Run with: npm install && npm start
// See README.md and .env.example for full setup instructions.
// ---------------------------------------------------------------------------

require("dotenv").config();
const express = require("express");
const path = require("path");
const fetch = require("node-fetch");
const mysql = require("mysql2/promise");
const crypto = require("crypto");
const {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
} = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

const app = express();

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "";
const FORMSPREE_ENDPOINT = process.env.FORMSPREE_ENDPOINT || "";

const DB_HOST = process.env.DB_HOST || "";
const DB_PORT = process.env.DB_PORT || 3306;
const DB_USER = process.env.DB_USER || "";
const DB_PASSWORD = process.env.DB_PASSWORD || "";
const DB_NAME = process.env.DB_NAME || "";

const dbConfigured = Boolean(DB_HOST && DB_USER && DB_NAME);
const pool = dbConfigured
  ? mysql.createPool({
      host: DB_HOST,
      port: DB_PORT,
      user: DB_USER,
      password: DB_PASSWORD,
      database: DB_NAME,
      waitForConnections: true,
      connectionLimit: 5,
    })
  : null;

// Set once startup connects successfully and the table exists — route
// handlers use this to give a clear "not configured/reachable" error
// instead of leaking raw SQL errors.
let dbReady = false;

async function initDb() {
  if (!pool) return;
  try {
    await pool.query(`
      CREATE TABLE IF NOT EXISTS rsvps (
        id INT AUTO_INCREMENT PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        email VARCHAR(255) NOT NULL,
        attending VARCHAR(10) NOT NULL,
        guests INT DEFAULT 1,
        dietary TEXT,
        message TEXT,
        submitted_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `);
    dbReady = true;
    console.log("Connected to MySQL and ensured the `rsvps` table exists.");
  } catch (err) {
    console.error(
      "Failed to connect to MySQL / create the `rsvps` table:",
      err.message
    );
    console.error(
      "Check DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME in .env, and that the database itself already exists (server.js creates the TABLE, not the DATABASE — see README.md)."
    );
  }
}
initDb();

app.use(express.json());
app.use(express.static(path.join(__dirname)));

function requireAdminPassword(req, res, next) {
  if (!ADMIN_PASSWORD) {
    return res.status(500).json({
      error: "ADMIN_PASSWORD is not set on the server. See .env.example.",
    });
  }

  const authHeader = req.headers.authorization || "";
  const provided = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";

  if (provided !== ADMIN_PASSWORD) {
    return res.status(401).json({ error: "Incorrect password." });
  }

  next();
}

app.post("/api/rsvp", async (req, res) => {
  const body = req.body || {};

  // Honeypot: the client already checks this, but a direct POST could skip
  // the browser entirely, so check again here. Pretend success either way.
  if (body.company) {
    return res.json({ ok: true });
  }

  const name = (body.name || "").trim();
  const email = (body.email || "").trim();
  const attending = (body.attending || "").trim();
  const guests = Number.parseInt(body.guests, 10) || 1;
  const dietary = (body.dietary || "").trim();
  const message = (body.message || "").trim();

  if (!name || !email || !attending) {
    return res.status(400).json({ error: "Name, email, and attending are required." });
  }

  if (!dbConfigured || !dbReady) {
    return res.status(501).json({
      error:
        "Database isn't configured or reachable on the server yet (DB_HOST/DB_USER/DB_NAME in .env). See README.md.",
    });
  }

  try {
    await pool.query(
      "INSERT INTO rsvps (name, email, attending, guests, dietary, message) VALUES (?, ?, ?, ?, ?, ?)",
      [name, email, attending, guests, dietary, message]
    );
  } catch (err) {
    console.error("Failed to save RSVP to MySQL:", err);
    return res.status(500).json({ error: "Failed to save your RSVP. Please try again." });
  }

  // Best-effort: the RSVP is already safely stored above, so a Formspree
  // hiccup here shouldn't fail the guest's submission — just log it.
  if (FORMSPREE_ENDPOINT) {
    try {
      const fsRes = await fetch(FORMSPREE_ENDPOINT, {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ name, email, attending, guests, dietary, message }),
      });
      if (!fsRes.ok) {
        console.warn("Formspree notification relay returned", fsRes.status);
      }
    } catch (err) {
      console.warn("Formspree notification relay failed:", err.message);
    }
  }

  res.json({ ok: true });
});

app.get("/api/rsvps", requireAdminPassword, async (req, res) => {
  if (!dbConfigured || !dbReady) {
    return res.status(501).json({
      error:
        "Database isn't configured or reachable on the server yet (DB_HOST/DB_USER/DB_NAME in .env). See README.md.",
    });
  }

  try {
    const [rows] = await pool.query("SELECT * FROM rsvps ORDER BY submitted_at DESC");
    const submissions = rows.map((row) => ({
      submittedAt: row.submitted_at,
      name: row.name,
      email: row.email,
      attending: row.attending,
      guests: row.guests,
      dietary: row.dietary,
      message: row.message,
    }));
    res.json({ submissions });
  } catch (err) {
    console.error("Failed to read RSVPs from MySQL:", err);
    res.status(500).json({ error: "Failed to read RSVPs from the database." });
  }
});

// ---------------------------------------------------------------------------
// Photo & video gallery (Cloudflare R2)
//
// Files never pass through this server. Instead:
//   POST /api/gallery/upload-url — validates the file's type/size and hands
//        back a short-lived presigned PUT URL; the browser uploads straight
//        to R2 with it (so large videos don't tie up the Node process).
//   GET  /api/gallery            — lists everything in the bucket with
//        short-lived presigned view + download URLs.
// The bucket itself stays private — every URL expires.
// ---------------------------------------------------------------------------

const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || "";
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || "";
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY || "";
const R2_BUCKET = process.env.R2_BUCKET || "";
const GALLERY_PASSWORD = process.env.GALLERY_PASSWORD || "";
const GALLERY_MAX_UPLOAD_MB = Number(process.env.GALLERY_MAX_UPLOAD_MB) || 2048;

const GALLERY_PREFIX = "gallery/";
const UPLOAD_URL_TTL = 60 * 60; // seconds — long enough for a slow video upload
const VIEW_URL_TTL = 6 * 60 * 60;

const r2Configured = Boolean(R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET);
const r2 = r2Configured
  ? new S3Client({
      region: "auto",
      endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: { accessKeyId: R2_ACCESS_KEY_ID, secretAccessKey: R2_SECRET_ACCESS_KEY },
      forcePathStyle: true,
      // Otherwise the SDK bakes a checksum of an *empty* body into presigned
      // upload URLs, and R2 rejects the real file as a checksum mismatch.
      requestChecksumCalculation: "WHEN_REQUIRED",
      responseChecksumValidation: "WHEN_REQUIRED",
    })
  : null;

function requireGallery(req, res, next) {
  if (!r2Configured) {
    return res.status(501).json({
      error: "The photo gallery isn't set up on the server yet (R2_* values in .env). See README.md.",
    });
  }
  if (GALLERY_PASSWORD && req.headers["x-gallery-password"] !== GALLERY_PASSWORD) {
    return res.status(401).json({ error: "Incorrect gallery password." });
  }
  next();
}

// Keep keys readable and safe: letters, digits, dot, dash, underscore.
function slugify(value, maxLen) {
  return String(value || "")
    .normalize("NFKD")
    .replace(/[^\w.\- ]+/g, "")
    .trim()
    .replace(/\s+/g, "_")
    .slice(0, maxLen);
}

// Key layout: gallery/<timestamp>-<random>/<uploader>/<filename>
function buildGalleryKey(uploader, filename) {
  const ext = path.extname(filename || "").toLowerCase().replace(/[^.a-z0-9]/g, "").slice(0, 10);
  const base = slugify(path.basename(filename || "file", path.extname(filename || "")), 80) || "file";
  const id = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  return `${GALLERY_PREFIX}${id}/${slugify(uploader, 40) || "Guest"}/${base}${ext}`;
}

function parseGalleryKey(key) {
  const [id = "", uploader = "Guest", ...rest] = key.slice(GALLERY_PREFIX.length).split("/");
  return { id, uploader: uploader.replace(/_/g, " "), filename: rest.join("/") || id };
}

function guessMediaType(filename) {
  const ext = path.extname(filename).toLowerCase();
  if ([".mp4", ".mov", ".m4v", ".webm", ".avi", ".mkv", ".3gp"].includes(ext)) return "video";
  return "image";
}

app.get("/api/gallery/config", (req, res) => {
  res.json({
    configured: r2Configured,
    passwordRequired: Boolean(GALLERY_PASSWORD),
    maxUploadMb: GALLERY_MAX_UPLOAD_MB,
  });
});

app.post("/api/gallery/upload-url", requireGallery, async (req, res) => {
  const { filename, contentType, size, uploader } = req.body || {};
  const type = String(contentType || "").toLowerCase();
  const bytes = Number(size);

  if (!filename || !(type.startsWith("image/") || type.startsWith("video/"))) {
    return res.status(400).json({ error: "Only photos and videos can be uploaded." });
  }
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return res.status(400).json({ error: "That file looks empty." });
  }
  if (bytes > GALLERY_MAX_UPLOAD_MB * 1024 * 1024) {
    return res.status(413).json({ error: `Files must be under ${GALLERY_MAX_UPLOAD_MB} MB.` });
  }

  const key = buildGalleryKey(uploader, filename);
  try {
    // ContentType and ContentLength are part of the signature, so the
    // browser can't swap in a different type or a bigger file.
    const url = await getSignedUrl(
      r2,
      new PutObjectCommand({ Bucket: R2_BUCKET, Key: key, ContentType: type, ContentLength: bytes }),
      { expiresIn: UPLOAD_URL_TTL, signableHeaders: new Set(["content-type"]) }
    );
    res.json({ url, key });
  } catch (err) {
    console.error("Failed to create R2 upload URL:", err);
    res.status(500).json({ error: "Couldn't start the upload. Please try again." });
  }
});

app.get("/api/gallery", requireGallery, async (req, res) => {
  try {
    const objects = [];
    let ContinuationToken;
    do {
      const page = await r2.send(
        new ListObjectsV2Command({ Bucket: R2_BUCKET, Prefix: GALLERY_PREFIX, ContinuationToken })
      );
      objects.push(...(page.Contents || []));
      ContinuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (ContinuationToken);

    objects.sort((a, b) => new Date(b.LastModified) - new Date(a.LastModified));

    const items = await Promise.all(
      objects
        .filter((obj) => obj.Size > 0)
        .map(async (obj) => {
          const { uploader, filename } = parseGalleryKey(obj.Key);
          const [viewUrl, downloadUrl] = await Promise.all([
            getSignedUrl(r2, new GetObjectCommand({ Bucket: R2_BUCKET, Key: obj.Key }), {
              expiresIn: VIEW_URL_TTL,
            }),
            getSignedUrl(
              r2,
              new GetObjectCommand({
                Bucket: R2_BUCKET,
                Key: obj.Key,
                ResponseContentDisposition: `attachment; filename="${filename.replace(/"/g, "")}"`,
              }),
              { expiresIn: VIEW_URL_TTL }
            ),
          ]);
          return {
            key: obj.Key,
            filename,
            uploader,
            size: obj.Size,
            uploadedAt: obj.LastModified,
            mediaType: guessMediaType(filename),
            viewUrl,
            downloadUrl,
          };
        })
    );

    res.json({ items });
  } catch (err) {
    console.error("Failed to list R2 gallery:", err);
    res.status(500).json({ error: "Couldn't load the gallery. Please try again." });
  }
});

app.listen(PORT, () => {
  console.log(`Wedding site running at http://localhost:${PORT}`);
  if (!ADMIN_PASSWORD) {
    console.warn("ADMIN_PASSWORD not set — /api/rsvps will refuse all requests until it is.");
  }
  if (!dbConfigured) {
    console.warn(
      "DB_HOST/DB_USER/DB_NAME not set — RSVPs won't be saved or readable until MySQL is configured."
    );
  }
  if (!FORMSPREE_ENDPOINT) {
    console.warn("FORMSPREE_ENDPOINT not set — you won't get email notifications for new RSVPs.");
  }
  if (!r2Configured) {
    console.warn("R2_ACCOUNT_ID/R2_ACCESS_KEY_ID/R2_SECRET_ACCESS_KEY/R2_BUCKET not set — the photo gallery is disabled.");
  }
});
