import express from "express";
import cors from "cors";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ======================= CONFIGURACIÓN =======================
const PUERTO = process.env.PORT || 3000; // Render define PORT automáticamente
const HOST = process.env.HOST || "0.0.0.0";
const ORIGEN_PERMITIDO = process.env.ORIGEN_PERMITIDO || "*"; // ej: https://yachay-cm.onrender.com (varios separados por coma)
const CLAVE_API = process.env.CLAVE_API || ""; // protege /documentos, /documento y /muestra (rutas administrativas)
const LIMITE_PETICIONES_MIN = Number(process.env.LIMITE_PETICIONES_MIN || 30); // por IP y por minuto

const CANDIDATAS_MCP = [
  process.env.RUTA_SERVIDOR_MCP,
  path.join(__dirname, "server.js"),
  path.join(__dirname, "..", "server.js"),
  path.join(__dirname, "..", "servidor.mcp", "server.js"),
  "C:\\Users\\tecnologiam\\Downloads\\servidor.mcp\\server.js",
].filter(Boolean);
const RUTA_SERVIDOR_MCP = CANDIDATAS_MCP.find((r) => fs.existsSync(r)) || CANDIDATAS_MCP[0];
// =============================================================

const IDIOMAS = ["Quechua", "Aimara"];
const err = (status, mensaje) => Object.assign(new Error(mensaje), { status });
const limpiarTexto = (x, max) => String(x ?? "").trim().slice(0, max);
const normalizarIdioma = (x) =>
  IDIOMAS.find((i) => i.toLowerCase() === String(x || "").toLowerCase()) || "Quechua";
const detectarIdioma = (texto) =>
  /aimara|aymara/i.test(texto) ? "Aimara" : /quechua|runasimi/i.test(texto) ? "Quechua" : "";
const normalizar = (s) =>
  String(s).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9\s]/g, " ");
const recortar = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// ======================= CONEXIÓN MCP =======================
let clientePromesa = null;

async function conectarMCP() {
  const transporte = new StdioClientTransport({
    command: process.execPath,
    args: [RUTA_SERVIDOR_MCP],
    cwd: path.dirname(RUTA_SERVIDOR_MCP),
  });
  const cliente = new Client({ name: "puente-web-mcp", version: "3.0.0" }, { capabilities: {} });
  transporte.onclose = () => {
    console.error("Conexión MCP cerrada; se reconectará en la próxima petición.");
    clientePromesa = null;
  };
  await cliente.connect(transporte);
  console.error("Conectado al servidor MCP:", RUTA_SERVIDOR_MCP);
  return cliente;
}

function obtenerCliente() {
  if (!clientePromesa) {
    clientePromesa = conectarMCP().catch((e) => {
      clientePromesa = null;
      throw e;
    });
  }
  return clientePromesa;
}

async function llamarHerramienta(nombre, argumentos = {}) {
  const cliente = await obtenerCliente();
  const resultado = await cliente.callTool({ name: nombre, arguments: argumentos });
  const texto = (resultado.content || [])
    .filter((c) => c.type === "text")
    .map((c) => c.text)
    .join("\n");
  if (resultado.isError) throw new Error(texto || "Error en la herramienta MCP");
  return texto;
}

async function llamarHerramientaJSON(nombre, argumentos = {}) {
  try {
    return JSON.parse(await llamarHerramienta(nombre, argumentos));
  } catch (e) {
    console.error(`Fallo la herramienta ${nombre}:`, e.message);
    throw err(502, "No se pudo consultar los documentos de referencia.");
  }
}

const MENSAJE_SIN_REFERENCIA =
  "No encontré documentos de referencia en el servidor (carpeta documentos vacía o sin texto legible).";

// ======================= MÓDULO: CHAT (búsqueda en los PDFs) =======================
async function moduloChat(body) {
  const texto = limpiarTexto(body.message, 500);
  if (!texto) throw err(400, "Falta el mensaje.");

  const datos = await llamarHerramientaJSON("buscar_entradas", {
    consulta: texto,
    idioma: detectarIdioma(texto),
    maxPalabras: 8,
    maxPorPalabra: 3,
  });
  if (datos.sinReferencia) return { reply: MENSAJE_SIN_REFERENCIA };

  const grupos = Object.entries(datos.resultados || {});
  if (!grupos.length) {
    return {
      reply:
        "Allillanchu / Kamisaraki. Escribe una palabra en español, quechua o aimara y te muestro lo que dicen mis documentos de referencia. " +
        (datos.sinResultados?.length
          ? `No encontré entradas para: ${datos.sinResultados.slice(0, 5).join(", ")}.`
          : "")
    };
  }

  const cuerpo = grupos
    .map(([palabra, lineas]) => `• ${palabra}: ${lineas.map((l) => recortar(l.texto, 120)).join(" | ")}`)
    .join("\n");
  const faltan = datos.sinResultados?.length
    ? `\nSin entradas para: ${datos.sinResultados.slice(0, 5).join(", ")}.`
    : "";
  return {
    reply: `Esto dicen mis documentos de referencia:\n${cuerpo}${faltan}\n(Búsqueda directa en tus PDFs; no genero frases nuevas.)`,
  };
}

// ======================= MÓDULO: VISIÓN =======================
// Identificar objetos en una foto requiere un modelo de visión; este servidor solo consulta los PDFs.
async function moduloVision() {
  return {
    reply:
      "En modo autónomo no puedo identificar objetos en fotos: eso requiere un modelo de visión y este servidor solo consulta tus PDFs. " +
      "Escribe el nombre del objeto en el chat (por ejemplo: casa) y te muestro su entrada en los documentos.",
  };
}

// ======================= MÓDULO: TRADUCCIÓN DE VIDEO (glosario) =======================
const MAX_BLOQUES_VIDEO = 40;

function extraerArregloJSON(texto, clave) {
  const i = texto.indexOf(clave);
  if (i < 0) return null;
  const ini = texto.indexOf("[", i);
  if (ini < 0) return null;
  let profundidad = 0;
  let enCadena = false;
  let escape = false;
  for (let j = ini; j < texto.length; j++) {
    const c = texto[j];
    if (enCadena) {
      if (escape) escape = false;
      else if (c === "\\") escape = true;
      else if (c === '"') enCadena = false;
      continue;
    }
    if (c === '"') enCadena = true;
    else if (c === "[") profundidad++;
    else if (c === "]") {
      profundidad--;
      if (profundidad === 0) {
        try {
          return JSON.parse(texto.slice(ini, j + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

async function fetchConTiempo(url, opciones = {}, ms = 15000) {
  const control = new AbortController();
  const temporizador = setTimeout(() => control.abort(), ms);
  try {
    return await fetch(url, { ...opciones, signal: control.signal });
  } finally {
    clearTimeout(temporizador);
  }
}

async function obtenerSubtitulosYouTube(videoId) {
  const cabeceras = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    "Accept-Language": "es-419,es;q=0.9,en;q=0.8",
    Cookie: "CONSENT=YES+1",
  };
  const pagina = await fetchConTiempo(
    `https://www.youtube.com/watch?v=${videoId}&hl=es`,
    { headers: cabeceras },
    15000
  );
  const html = await pagina.text();
  const pistas = extraerArregloJSON(html, '"captionTracks":');
  if (!Array.isArray(pistas) || !pistas.length) return [];

  const esManual = (p) => p.kind !== "asr";
  const pista =
    pistas.find((p) => p.languageCode?.startsWith("es") && esManual(p)) ||
    pistas.find((p) => p.languageCode?.startsWith("es")) ||
    pistas.find((p) => p.languageCode?.startsWith("en") && esManual(p)) ||
    pistas[0];
  if (!pista?.baseUrl) return [];

  const rSubs = await fetchConTiempo(`${pista.baseUrl}&fmt=json3`, { headers: cabeceras }, 15000);
  if (!rSubs.ok) return [];
  const json = await rSubs.json().catch(() => null);
  const eventos = (json?.events || []).filter((e) => Array.isArray(e.segs));

  const bloques = [];
  let actual = null;
  for (const e of eventos) {
    const t = e.segs.map((s) => s.utf8 || "").join("").replace(/\s+/g, " ").trim();
    if (!t) continue;
    const seg = (e.tStartMs || 0) / 1000;
    if (!actual) actual = { seg, texto: t };
    else if (seg - actual.seg < 6 && actual.texto.length + t.length < 160) actual.texto += " " + t;
    else {
      bloques.push(actual);
      actual = { seg, texto: t };
    }
    if (bloques.length >= MAX_BLOQUES_VIDEO) break;
  }
  if (actual && bloques.length < MAX_BLOQUES_VIDEO) bloques.push(actual);
  return bloques;
}

const mmss = (s) =>
  `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

async function moduloVideo(body) {
  const idioma = normalizarIdioma(body.targetLanguage);
  let id = limpiarTexto(body.videoId, 20);
  if (!/^[\w-]{11}$/.test(id)) {
    const m = String(body.videoUrl || "").match(/(?:v=|youtu\.be\/|shorts\/|embed\/)([\w-]{11})/);
    id = m ? m[1] : "";
  }
  if (!id) throw err(400, "Enlace de YouTube no válido.");

  const sinSubtitulos = {
    subtitles: [],
    reply:
      "No pude obtener los subtítulos de este video (puede no tenerlos o YouTube bloqueó la consulta desde el servidor).",
  };

  let bloques;
  try {
    bloques = await obtenerSubtitulosYouTube(id);
  } catch (e) {
    console.error("Error obteniendo subtítulos:", e.message);
    return sinSubtitulos;
  }
  if (!bloques.length) return sinSubtitulos;

  let datos;
  try {
    datos = await llamarHerramientaJSON("buscar_entradas", {
      consulta: bloques.map((b) => b.texto).join(" ").slice(0, 8000),
      idioma,
      maxPalabras: 150,
      maxPorPalabra: 1,
    });
  } catch {
    return { subtitles: [], reply: "No pude consultar los documentos de referencia en este momento." };
  }
  if (datos.sinReferencia) return { subtitles: [], reply: MENSAJE_SIN_REFERENCIA };

  const subtitles = [
    "Aviso: sin un modelo de IA no hay traducción de frases completas. Se muestran los subtítulos originales con las entradas que tus PDFs tienen para sus palabras.",
  ];
  for (const b of bloques) {
    const vistas = new Set();
    const glosario = [];
    for (const tok of normalizar(b.texto).split(/\s+/)) {
      if (vistas.has(tok) || !datos.resultados?.[tok]) continue;
      vistas.add(tok);
      glosario.push(recortar(datos.resultados[tok][0].texto, 70));
      if (glosario.length >= 4) break;
    }
    subtitles.push(
      `[${mmss(b.seg)}] ${b.texto} → Glosario ${idioma}: ${
        glosario.length ? glosario.join("; ") : "sin entradas en los documentos"
      }`
    );
  }
  return { subtitles };
}

// ======================= MÓDULO: JUEGOS (a partir de las entradas de los PDFs) =======================
const JUEGOS_VALIDOS = ["Adivinanzas", "Crucigramas", "Memoria", "Qillqa - Desafío"];
const MENSAJE_JUEGO_SIN_DATOS =
  "No pude reconocer suficientes entradas de diccionario en tus PDFs para armar este juego. Verifica que tengan líneas como «palabra: significado».";

function barajar(arreglo) {
  const r = [...arreglo];
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
}

// Desordena una lista (palabras o letras) asegurando que no quede igual al original
function desordenar(items) {
  if (new Set(items).size < 2) return [...items];
  let r = barajar(items);
  for (let i = 0; i < 10 && r.join("\u0001") === items.join("\u0001"); i++) r = barajar(items);
  return r;
}

async function moduloJuego(body) {
  const nombre = limpiarTexto(body.gameName, 40);
  if (!JUEGOS_VALIDOS.includes(nombre)) throw err(400, "Juego no reconocido.");

  const idioma = IDIOMAS[Math.floor(Math.random() * IDIOMAS.length)];
  const pedir = (cantidad, extra = {}) =>
    llamarHerramientaJSON("entradas_para_juego", { cantidad, idioma, ...extra });
  const marca = (d) => (d.filtrado ? ` (${idioma})` : "");

  if (nombre === "Adivinanzas") {
    const d = await pedir(1);
    const e = d.entradas?.[0];
    if (!e) return { reply: MENSAJE_JUEGO_SIN_DATOS };
    return {
      reply:
        `Adivinanza${marca(d)}:\n¿Qué palabra corresponde a «${e.der}»?\n` +
        `Pista: empieza con «${e.izq[0]}» y tiene ${e.izq.length} letras.\n\nRespuesta: ${e.izq}`,
    };
  }

  if (nombre === "Crucigramas") {
    const d = await pedir(4);
    const es = d.entradas || [];
    if (es.length < 3) return { reply: MENSAJE_JUEGO_SIN_DATOS };
    const pistas = es.map((e, i) => `${i + 1}) «${e.der}» (${e.izq.length} letras)`).join("\n");
    const respuestas = es.map((e, i) => `${i + 1}) ${e.izq}`).join("\n");
    return { reply: `Mini crucigrama${marca(d)}. Pistas:\n${pistas}\n\nRespuestas:\n${respuestas}` };
  }

  if (nombre === "Memoria") {
    const d = await pedir(6);
    const es = d.entradas || [];
    if (es.length < 4) return { reply: MENSAJE_JUEGO_SIN_DATOS };
    const letras = "ABCDEF";
    const columnaB = barajar(es.map((e, i) => ({ texto: e.der, i })));
    const A = es.map((e, i) => `${i + 1}. ${e.izq}`).join("\n");
    const B = columnaB.map((x, k) => `${letras[k]}. ${x.texto}`).join("\n");
    const resp = es
      .map((e, i) => `${i + 1} → ${letras[columnaB.findIndex((x) => x.i === i)]}`)
      .join("   ");
    return { reply: `Memoria${marca(d)}. Une cada palabra con su pareja.\n\nColumna A:\n${A}\n\nColumna B:\n${B}\n\nRespuestas: ${resp}` };
  }

  // Qillqa - Desafío: ordenar una frase corta; si no hay frases, ordenar las letras de una palabra
  let d = await pedir(1, { minPalabras: 2, maxPalabras: 5 });
  let e = d.entradas?.[0];
  if (e) {
    const palabras = e.izq.split(/\s+/);
    return {
      reply:
        `Qillqa - Desafío${marca(d)}:\nOrdena las palabras para formar la frase: ${desordenar(palabras).join(" / ")}\n` +
        `Pista: «${e.der}»\n\nRespuesta: ${e.izq}`,
    };
  }
  d = await pedir(1, { minPalabras: 1, maxPalabras: 1 });
  e = d.entradas?.[0];
  if (!e || e.izq.length < 4) return { reply: MENSAJE_JUEGO_SIN_DATOS };
  return {
    reply:
      `Qillqa - Desafío${marca(d)}:\nOrdena las letras para formar la palabra: ${desordenar([...e.izq]).join(" ")}\n` +
      `Pista: «${e.der}»\n\nRespuesta: ${e.izq}`,
  };
}

// ======================= SERVIDOR HTTP =======================
const app = express();
app.set("trust proxy", 1); // Render usa un proxy
app.set("json spaces", 2);

const origenes =
  ORIGEN_PERMITIDO === "*" ? "*" : ORIGEN_PERMITIDO.split(",").map((o) => o.trim()).filter(Boolean);
app.use(cors({ origin: origenes }));
app.use(express.json({ limit: "15mb" })); // las fotos de la cámara llegan en base64

// Límite de peticiones por IP
const contadores = new Map();
setInterval(() => {
  const limite = Date.now() - 60000;
  for (const [ip, r] of contadores) if (r.inicio < limite) contadores.delete(ip);
}, 60000).unref();

function limitarPeticiones(req, res, next) {
  const ahora = Date.now();
  const r = contadores.get(req.ip) || { inicio: ahora, n: 0 };
  if (ahora - r.inicio > 60000) {
    r.inicio = ahora;
    r.n = 0;
  }
  r.n++;
  contadores.set(req.ip, r);
  if (r.n > LIMITE_PETICIONES_MIN) {
    return res.status(429).json({ ok: false, error: "Demasiadas peticiones. Espera un minuto." });
  }
  next();
}

// Rutas administrativas: requieren CLAVE_API (si no está definida, quedan deshabilitadas)
function soloAdmin(req, res, next) {
  if (!CLAVE_API) {
    return res.status(403).json({ ok: false, error: "Ruta deshabilitada: define CLAVE_API en el servidor." });
  }
  if (req.header("x-api-key") !== CLAVE_API) {
    return res.status(401).json({ ok: false, error: "Clave de API inválida." });
  }
  next();
}

// ======================= PÁGINA WEB (archivos estáticos) =======================
// Solo se entregan extensiones "de web": nunca .js, .json ni .pdf, ni las carpetas documentos y
// node_modules, ni archivos ocultos. Así no se pueden descargar server.js, puente.js, package.json,
// historial_secreto.json ni tus PDFs aunque estén en la misma carpeta.
const EXTENSIONES_ESTATICAS = new Set([
  ".html", ".css", ".ico", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg",
  ".woff", ".woff2", ".webmanifest",
]);

function esRutaEstaticaPermitida(ruta) {
  if (/^\/(documentos|node_modules)(\/|$)/i.test(ruta)) return false;
  if (ruta.split("/").some((parte) => parte.startsWith("."))) return false;
  const ext = path.extname(ruta).toLowerCase();
  return ext === "" || EXTENSIONES_ESTATICAS.has(ext);
}

const servirEstaticos = express.static(__dirname, {
  index: "index.html", // la ruta "/" carga index.html automáticamente
  dotfiles: "ignore",
  maxAge: "1h",
  setHeaders: (res) => res.setHeader("X-Content-Type-Options", "nosniff"),
});

app.use((req, res, next) => {
  if (req.method !== "GET" && req.method !== "HEAD") return next();
  let ruta;
  try {
    ruta = decodeURIComponent(req.path);
  } catch {
    return res.status(400).json({ ok: false, error: "Ruta no válida." });
  }
  if (!esRutaEstaticaPermitida(ruta)) return next();
  servirEstaticos(req, res, next);
});

// Respaldo: solo se muestra si no existe index.html junto a puente.js
app.get("/", (req, res) => {
  res.json({
    ok: true,
    mensaje: "Puente Yachay-MCP funcionando, pero no se encontró index.html junto a puente.js.",
    ruta_web: "POST /api/mcp",
  });
});

// ======================= API =======================
const api = express.Router();

api.get("/salud", async (req, res) => {
  try {
    const cliente = await obtenerCliente();
    const { tools } = await cliente.listTools();
    res.json({
      ok: true,
      modo: "autónomo: búsqueda directa en los PDFs, sin IA generativa",
      herramientas: tools.map((t) => t.name),
    });
  } catch (e) {
    console.error("Error en /salud:", e);
    res.status(502).json({ ok: false, error: "No se pudo conectar con el servidor MCP." });
  }
});

api.get("/documentos", soloAdmin, async (req, res) => {
  try {
    const texto = await llamarHerramienta("listar_documentos");
    const archivos = texto
      .split("\n")
      .map((linea) => linea.match(/^(.*) \((\d+) KB\)$/))
      .filter(Boolean)
      .map((m) => ({ nombre: m[1], tamanoKB: Number(m[2]) }));
    res.json({ ok: true, total: archivos.length, archivos, mensaje: archivos.length ? undefined : texto });
  } catch (e) {
    console.error("Error en /documentos:", e);
    res.status(502).json({ ok: false, error: e.message });
  }
});

api.get("/documento", soloAdmin, async (req, res) => {
  const nombre = req.query.nombre;
  if (!nombre) return res.status(400).json({ ok: false, error: "Falta el parámetro ?nombre=" });
  try {
    const texto = await llamarHerramienta("leer_documento", { nombre });
    res.json({ ok: true, nombre, texto });
  } catch (e) {
    console.error("Error en /documento:", e);
    res.status(502).json({ ok: false, error: e.message });
  }
});

// Diagnóstico: cuántas líneas de tus PDFs se reconocen como "palabra: significado"
api.get("/muestra", soloAdmin, async (req, res) => {
  try {
    res.json({ ok: true, ...(await llamarHerramientaJSON("muestra_vocabulario", { cantidad: 8 })) });
  } catch (e) {
    res.status(e.status || 502).json({ ok: false, error: e.message });
  }
});

// Ruta que usa la página web: POST /api/mcp con { module, ... }
api.post("/mcp", limitarPeticiones, async (req, res) => {
  const body = req.body || {};
  try {
    let salida;
    switch (body.module) {
      case "chat":
        salida = await moduloChat(body);
        break;
      case "vision":
        salida = await moduloVision(body);
        break;
      case "video_translation":
        salida = await moduloVideo(body);
        break;
      case "game":
        salida = await moduloJuego(body);
        break;
      default:
        throw err(400, "Módulo no reconocido.");
    }
    res.json(salida);
  } catch (e) {
    console.error(`Error en módulo ${body.module}:`, e);
    const status = e.status || 500;
    res.status(status).json({
      ok: false,
      error: e.status ? e.message : "No se pudo procesar la solicitud.",
    });
  }
});

app.use("/api", api);
app.use("/", api);

app.use((req, res) => {
  res.status(404).json({ ok: false, error: `Ruta no encontrada: ${req.method} ${req.path}` });
});

app.listen(PUERTO, HOST, () => {
  console.error(`Puente escuchando en http://${HOST}:${PUERTO}`);
  console.error(`Servidor MCP: ${RUTA_SERVIDOR_MCP} (existe: ${fs.existsSync(RUTA_SERVIDOR_MCP)})`);
  console.error(`index.html: ${path.join(__dirname, "index.html")} (existe: ${fs.existsSync(path.join(__dirname, "index.html"))})`);
  if (!CLAVE_API) console.error("AVISO: sin CLAVE_API, las rutas /documentos, /documento y /muestra están deshabilitadas.");
  if (ORIGEN_PERMITIDO === "*") console.error("AVISO: CORS abierto a cualquier origen. Define ORIGEN_PERMITIDO con la dirección de tu web.");
});
