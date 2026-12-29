import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import {
  getFirestore, doc, collection, getDoc, getDocs, setDoc, deleteDoc, writeBatch, runTransaction, serverTimestamp, Bytes, query, limit,
} from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';
import { firebaseConfig } from './firebase-config.js?v=8';

export const app = initializeApp(firebaseConfig);
export const db = getFirestore(app);

export const OWNER = 'rb077858@gmail.com';
export const ACCEPT = '.pdf,application/pdf,image/*,.txt,text/plain';
const CHUNK_SIZE = 750 * 1024; // מסמך ב-Firestore מוגבל ל-1MB
const MAX_SIZE = 15 * 1024 * 1024;

export const isOwner = (user) => user?.email === OWNER && user.emailVerified;

// ---------- עזרים ----------

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
export const ms = (ts) => ts?.toMillis?.() ?? Date.now();

export function formatSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB';
  return (bytes / 1024 / 1024).toFixed(1) + ' MB';
}

export function fileKind({ name, type }) {
  const n = name.toLowerCase();
  if (type === 'application/pdf' || n.endsWith('.pdf')) return 'pdf';
  if (type?.startsWith('image/')) return 'img';
  if (type === 'text/plain' || n.endsWith('.txt')) return 'txt';
  return null;
}

const KIND_LABEL = { pdf: 'PDF', img: 'IMG', txt: 'TXT' };
export function sheetIcon(f) {
  const k = fileKind(f) ?? 'txt';
  return `<span class="sheet ${k}" aria-hidden="true">${KIND_LABEL[k]}</span>`;
}

export function errorText(err) {
  switch (err.code) {
    case 'permission-denied': return 'אין הרשאה לפעולה הזו';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
    case 'auth/invalid-login-credentials': return 'סיסמה שגויה';
    case 'auth/too-many-requests': return 'יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.';
    case 'auth/operation-not-allowed': return 'כניסה עם סיסמה עוד לא הופעלה ב-Firebase';
    case 'auth/network-request-failed':
    case 'unavailable': return 'אין חיבור לאינטרנט';
    case 'auth/popup-blocked': return 'הדפדפן חסם את החלון של Google';
    default: return 'שגיאה: ' + err.message;
  }
}

export function toast(text, err = false) {
  const t = document.getElementById('toast');
  t.textContent = text;
  t.className = 'toast show' + (err ? ' err' : '');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove('show'), 3000);
}

// ---------- קבצים ----------

// מעלה קובץ. התוכן נשמר קודם והרשומה אחרונה, כדי שקובץ חלקי לא יופיע ברשימה.
export async function uploadFile(file, { locked, printsLeft }, onProgress) {
  if (file.size > MAX_SIZE) throw new Error(`הקובץ גדול מדי (עד ${formatSize(MAX_SIZE)})`);
  const ref = doc(collection(db, 'prints'));
  const chunks = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
  const buf = new Uint8Array(await file.arrayBuffer());
  let written = 0;
  try {
    for (; written < chunks; written++) {
      const part = buf.slice(written * CHUNK_SIZE, (written + 1) * CHUNK_SIZE);
      await setDoc(doc(ref, 'chunks', String(written)), { d: Bytes.fromUint8Array(part) });
      onProgress?.((written + 1) / chunks);
    }
    await setDoc(ref, {
      name: file.name.slice(0, 300),
      type: file.type || '',
      size: file.size,
      chunks,
      createdAt: serverTimestamp(),
      locked,
      printsLeft,
      printCount: 0,
      lastPrintedAt: null,
      hidden: false,
    });
  } catch (err) {
    for (let i = 0; i < written; i++) deleteDoc(doc(ref, 'chunks', String(i))).catch(() => {});
    throw err;
  }
}

export async function deleteFile(f, path = 'prints') {
  const batch = writeBatch(db);
  for (let i = 0; i < (f.chunks || 0); i++) batch.delete(doc(db, path, f.id, 'chunks', String(i)));
  batch.delete(doc(db, path, f.id));
  await batch.commit();
}

export async function downloadFile(f) {
  const parts = await Promise.all(
    Array.from({ length: f.chunks }, (_, i) => getDoc(doc(db, 'prints', f.id, 'chunks', String(i)))),
  );
  if (parts.some((p) => !p.exists())) throw new Error('הקובץ כבר לא קיים');
  return { name: f.name, type: f.type, blob: new Blob(parts.map((p) => p.data().d.toUint8Array()), { type: f.type || 'application/octet-stream' }) };
}

// רושם הדפסה אחת. קובץ שנגמרו לו ההדפסות נעלם מהמסך הראשי.
export function countPrint(id) {
  const ref = doc(db, 'prints', id);
  return runTransaction(db, async (tx) => {
    const f = (await tx.get(ref)).data();
    if (!f || f.hidden) throw new Error('הקובץ כבר לא ברשימה');
    const printsLeft = f.printsLeft === null ? null : f.printsLeft - 1;
    tx.update(ref, { printsLeft, printCount: f.printCount + 1, lastPrintedAt: serverTimestamp(), hidden: printsLeft === 0 });
  });
}

// ---------- נתונים מהגרסה הקודמת של האתר ----------

const OLD = ['files', 'codes', 'users', 'claims', 'access', 'queue'];

export async function hasOldData() {
  const found = await Promise.all(OLD.map(async (c) => !(await getDocs(query(collection(db, c), limit(1)))).empty));
  return found.some(Boolean);
}

export async function deleteOldData() {
  for (const c of OLD) {
    for (const d of (await getDocs(collection(db, c))).docs) await deleteFile({ id: d.id, chunks: d.data().chunks }, c);
  }
}

// ---------- הדפסה ----------

let pdfjsPromise;
function loadPdfJs() {
  pdfjsPromise ??= import('https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/build/pdf.min.mjs').then((m) => {
    m.GlobalWorkerOptions.workerSrc = 'https://cdn.jsdelivr.net/npm/pdfjs-dist@4.4.168/build/pdf.worker.min.mjs';
    return m;
  });
  return pdfjsPromise;
}

async function pdfToImages(blob) {
  const pdfjs = await loadPdfJs();
  const pdf = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
  const urls = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const page = await pdf.getPage(p);
    const viewport = page.getViewport({ scale: 2.5 });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
    const img = await new Promise((r) => canvas.toBlob(r, 'image/png'));
    urls.push(URL.createObjectURL(img));
  }
  return urls;
}

// מכין מסמך הדפסה ב-iframe נסתר ופותח את חלונית ההדפסה של כרום.
// מחזיר Promise שמתממש כשהחלונית נסגרה.
export async function printFile({ name, type, blob }, beforePrint) {
  const lower = name.toLowerCase();
  const urls = [];
  let body;
  if (type === 'application/pdf' || lower.endsWith('.pdf')) {
    urls.push(...(await pdfToImages(blob)));
    body = urls.map((u) => `<div class="pg"><div class="im"><img src="${u}"></div></div>`).join('');
  } else if (type?.startsWith('image/')) {
    urls.push(URL.createObjectURL(blob));
    body = `<div class="pg"><div class="im"><img src="${urls[0]}"></div></div>`;
  } else {
    body = `<pre>${esc(await blob.text())}</pre>`;
  }

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>${esc(name)}</title><style>
    @page { margin: 0; }
    html, body { margin: 0; padding: 0; }
    .pg { width: 100%; height: 100vh; display: flex; flex-direction: column; break-after: page; overflow: hidden; }
    .pg:last-child { break-after: auto; }
    .im { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; }
    .im img { width: 100%; height: 100%; object-fit: contain; }
    pre { white-space: pre-wrap; font: 12pt/1.4 monospace; margin: 15mm; }
  </style></head><body>${body}</body></html>`;

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
  document.body.appendChild(iframe);
  await new Promise((r) => {
    iframe.onload = r;
    iframe.srcdoc = html;
  });
  const w = iframe.contentWindow;
  await Promise.all([...w.document.images].map((img) => img.decode().catch(() => {})));

  // הקובץ מוכן: רושמים את ההדפסה רק עכשיו, כדי שקובץ פגום לא יבזבז אחת
  try {
    await beforePrint?.();
  } catch (err) {
    iframe.remove();
    throw err;
  }

  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    w.addEventListener('afterprint', finish, { once: true });
    w.focus();
    const t0 = Date.now();
    w.print();
    // בכרום print() חוסם עד שהחלונית נסגרת
    if (Date.now() - t0 > 150) return finish();
    // גיבוי: אם לא נחסם ולא הגיע afterprint, ממשיכים כשהחלון חוזר לפוקוס או אחרי דקה
    window.addEventListener('focus', finish, { once: true });
    setTimeout(finish, 60000);
  });

  setTimeout(() => {
    iframe.remove();
    urls.forEach((u) => URL.revokeObjectURL(u));
  }, 1000);
}
