import express from "express";
import cors from "cors";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ======================= CONFIGURACIÓN =======================
const PUERTO = process.env.PORT || 3000; // Render define PORT automáticamente
const HOST = process.env.HOST || "0.0.0.0";
const ORIGEN_PERMITIDO = process.env.ORIGEN_PERMITIDO || "*"; // ej: https://yachay-cm.onrender.com (varios separados por coma)
const CLAVE_API = process.env.CLAVE_API || ""; // protege /documentos, /documento y /muestra (rutas administrativas)
const LIMITE_PETICIONES_MIN = Number(process.env.LIMITE_PETICIONES_MIN || 30); // por IP y por minuto

// Dónde está el servidor MCP (server.js). Solo se usa para ubicar su carpeta y para /salud.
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
const limpiarEspacios = (s) => normalizar(s).replace(/\s+/g, " ").trim();
const recortar = (s, n) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

// ======================= BIBLIOTECA: LECTURA DE LOS PDFs (con respaldo seguro) =======================
// Lee los documentos directamente de la carpeta "documentos" del servidor MCP. Si la carpeta o los
// archivos no existen (o no se pueden leer) NO se lanza ningún error: se devuelve un "estado" y el
// flujo continúa con una respuesta autónoma.
const EXT_VOCABULARIO = [".pdf", ".txt", ".md", ".csv"];
const cacheTextos = new Map(); // ruta -> { mtime, texto, lineas }

const PALABRAS_VACIAS = new Set([
  "que", "los", "las", "una", "uno", "unos", "unas", "del", "por", "con", "para", "como", "pero",
  "esta", "este", "esto", "ese", "esa", "muy", "mas", "sus", "mis", "tus", "hay", "son", "era",
  "ser", "fue", "hola", "dime", "dame", "cual", "cuales", "cuando", "donde", "quien", "dice",
  "decir", "significa", "palabra", "palabras", "traduce", "traducir", "traduccion", "quechua",
  "aimara", "aymara", "runasimi", "idioma", "frase", "favor", "puedes", "quiero", "sobre"
]);

const MENSAJES_ESTADO = {
  sin_carpeta: "Todavía no hay una carpeta «documentos» con material de referencia en el servidor, así que no puedo buscar vocabulario.",
  sin_archivos: "La carpeta «documentos» está vacía, así que no puedo buscar vocabulario.",
  sin_texto: "No pude extraer texto de los documentos (¿son PDFs escaneados como imagen?).",
};
const mensajeEstado = (estado) =>
  `${MENSAJES_ESTADO[estado] || "No hay documentos de referencia disponibles."} Sube tus PDFs de Quechua y Aimara a esa carpeta y vuelve a intentarlo.`;

let pdfParseFn;
function obtenerPdfParse() {
  if (pdfParseFn !== undefined) return pdfParseFn;
  try {
    pdfParseFn = require("pdf-parse/lib/pdf-parse.js");
  } catch (e) {
    console.error("pdf-parse no está disponible; se omitirán los PDFs:", e.message);
    pdfParseFn = null;
  }
  return pdfParseFn;
}

// Busca la carpeta "documentos" empezando por la del servidor MCP; se revisa en cada consulta
function carpetaDocumentos() {
  const candidatas = [
    process.env.RUTA_DOCUMENTOS,
    path.join(path.dirname(RUTA_SERVIDOR_MCP), "documentos"),
    path.join(__dirname, "documentos"),
    path.join(__dirname, "..", "documentos"),
    path.join(__dirname, "..", "servidor.mcp", "documentos"),
  ].filter(Boolean);
  for (const c of candidatas) {
    try {
      if (fs.statSync(c).isDirectory()) return c;
    } catch {
      /* no existe: se prueba la siguiente */
    }
  }
  return null;
}

function rutasRelativas(carpeta, base = "") {
  let entradas = [];
  try {
    entradas = fs.readdirSync(carpeta, { withFileTypes: true });
  } catch (e) {
    console.error(`No se pudo leer la carpeta ${carpeta}:`, e.code || e.message);
    return [];
  }
  let resultado = [];
  for (const e of entradas) {
    const rel = base ? path.join(base, e.name) : e.name;
    if (e.isDirectory()) resultado = resultado.concat(rutasRelativas(path.join(carpeta, e.name), rel));
    else resultado.push(rel);
  }
  return resultado;
}

// Devuelve { mtime, texto, lineas } o null si el archivo no se puede leer
async function leerTexto(ruta) {
  let mtime;
  try {
    mtime = fs.statSync(ruta).mtimeMs;
  } catch {
    return null;
  }
  const guardado = cacheTextos.get(ruta);
  if (guardado && guardado.mtime === mtime) return guardado;
  try {
    let texto;
    if (path.extname(ruta).toLowerCase() === ".pdf") {
      const pdfParse = obtenerPdfParse();
      if (!pdfParse) return null;
      texto = (await pdfParse(fs.readFileSync(ruta))).text;
    } else {
      texto = fs.readFileSync(ruta, "utf8");
    }
    const nuevo = { mtime, texto, lineas: null };
    cacheTextos.set(ruta, nuevo);
    return nuevo;
  } catch (e) {
    console.error(`No se pudo leer ${ruta}:`, e.code || e.message);
    return null;
  }
}

// Reconoce líneas tipo "palabra: significado", "palabra - significado", "palabra = significado"
function parsearEntrada(linea) {
  const m = /^([^:–—=|\t]{1,45}?)\s*(?::|–|—|=|\||\s-\s|\t)\s*(.{2,120})$/.exec(linea);
  if (!m) return null;
  const izq = m[1].trim();
  const der = m[2].trim();
  if (!/[a-záéíóúñü]/i.test(izq) || !/[a-záéíóúñü]/i.test(der)) return null;
  if (izq.split(/\s+/).length > 5) return null;
  return { izq, der, izqN: limpiarEspacios(izq), derN: limpiarEspacios(der) };
}

function lineasDe(c, rel) {
  if (!c.lineas) {
    c.lineas = c.texto
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter((l) => l.length >= 3 && l.length <= 200)
      .map((l) => ({ archivo: rel, texto: l, norm: " " + limpiarEspacios(l) + " ", entrada: parsearEntrada(l) }));
  }
  return c.lineas;
}

function patronIdioma(idioma) {
  const n = limpiarEspacios(idioma || "");
  if (n === "quechua") return /quechua|runasimi|kichwa/i;
  if (n === "aimara" || n === "aymara") return /aimara|aymara/i;
  return null;
}

// Carga las líneas de todos los documentos. estado: ok | sin_carpeta | sin_archivos | sin_texto
async function cargarCorpus(idioma = "") {
  const vacio = (estado) => ({ estado, lineas: [], filtrado: false, archivos: 0 });
  const carpeta = carpetaDocumentos();
  if (!carpeta) return vacio("sin_carpeta");

  const rels = rutasRelativas(carpeta).filter((r) => EXT_VOCABULARIO.includes(path.extname(r).toLowerCase()));
  if (!rels.length) return vacio("sin_archivos");

  const porArchivo = new Map();
  for (const rel of rels) {
    const c = await leerTexto(path.join(carpeta, rel));
    if (c) porArchivo.set(rel, lineasDe(c, rel));
  }
  if (!porArchivo.size) return vacio("sin_texto");

  const re = patronIdioma(idioma);
  const coinciden = re ? [...porArchivo.keys()].filter((r) => re.test(r)) : [];
  const usar = coinciden.length ? coinciden : [...porArchivo.keys()];
  return {
    estado: "ok",
    lineas: usar.flatMap((r) => porArchivo.get(r)),
    filtrado: coinciden.length > 0,
    archivos: porArchivo.size,
  };
}

function tokensDe(texto) {
  return [
    ...new Set(
      normalizar(texto)
        .split(/\s+/)
        .filter((t) => t.length >= 3 && !PALABRAS_VACIAS.has(t))
    ),
  ];
}

const limitarNumero = (x, min, max, defecto) => {
  const n = Number(x);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : defecto;
};

function barajar(arreglo) {
  const r = [...arreglo];
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
}

// Para cada palabra de la consulta devuelve las líneas de los documentos que la contienen
async function buscarEntradas({ consulta = "", idioma = "", maxPalabras = 12, maxPorPalabra = 3 }) {
  const corpus = await cargarCorpus(idioma);
  if (corpus.estado !== "ok") return { estado: corpus.estado, resultados: {}, sinResultados: [], filtrado: false };

  const tokens = tokensDe(consulta).slice(0, limitarNumero(maxPalabras, 1, 150, 12));
  const porPalabra = limitarNumero(maxPorPalabra, 1, 10, 3);
  const resultados = {};
  const sinResultados = [];

  for (const tok of tokens) {
    let aciertos = corpus.lineas.filter((l) => l.norm.includes(" " + tok + " "));
    if (!aciertos.length && tok.length >= 4) aciertos = corpus.lineas.filter((l) => l.norm.includes(" " + tok));
    if (!aciertos.length) {
      sinResultados.push(tok);
      continue;
    }
    const puntaje = (l) =>
      l.entrada && (l.entrada.izqN === tok || l.entrada.derN === tok) ? 0 : l.norm.startsWith(" " + tok) ? 1 : 2;
    aciertos.sort((a, b) => puntaje(a) - puntaje(b) || a.texto.length - b.texto.length);

    const vistos = new Set();
    resultados[tok] = [];
    for (const l of aciertos) {
      if (vistos.has(l.texto)) continue;
      vistos.add(l.texto);
      resultados[tok].push({ archivo: l.archivo, texto: l.texto });
      if (resultados[tok].length >= porPalabra) break;
    }
  }
  return { estado: "ok", resultados, sinResultados, filtrado: corpus.filtrado };
}

// Entradas "palabra: significado" al azar, para armar los juegos
async function entradasParaJuego({ cantidad = 4, idioma = "", minPalabras = 1, maxPalabras = 5 }) {
  const corpus = await cargarCorpus(idioma);
  if (corpus.estado !== "ok") return { estado: corpus.estado, entradas: [], filtrado: false };

  const minP = limitarNumero(minPalabras, 1, 5, 1);
  const maxP = limitarNumero(maxPalabras, minP, 5, 5);
  const vistos = new Set();
  const unicas = corpus.lineas
    .filter((l) => l.entrada)
    .map((l) => ({ izq: l.entrada.izq, der: l.entrada.der }))
    .filter((e) => {
      const n = e.izq.split(/\s+/).length;
      return (
        e.izq.length >= 2 && e.izq.length <= 30 &&
        e.der.length >= 2 && e.der.length <= 60 &&
        !/\d/.test(e.izq) && !/\d/.test(e.der) &&
        n >= minP && n <= maxP
      );
    })
    .filter((e) => {
      const k = limpiarEspacios(e.izq);
      if (vistos.has(k)) return false;
      vistos.add(k);
      return true;
    });

  return {
    estado: "ok",
    entradas: barajar(unicas).slice(0, limitarNumero(cantidad, 1, 10, 4)),
    filtrado: corpus.filtrado,
  };
}

// Diagnóstico: cuántas líneas se reconocen como entrada de diccionario
async function muestraVocabulario(cantidad = 8) {
  const corpus = await cargarCorpus("");
  if (corpus.estado !== "ok") return { estado: corpus.estado, mensaje: mensajeEstado(corpus.estado) };
  const entradas = corpus.lineas.filter((l) => l.entrada);
  const otras = corpus.lineas.filter((l) => !l.entrada);
  const n = limitarNumero(cantidad, 1, 20, 8);
  return {
    estado: "ok",
    archivos: corpus.archivos,
    lineas: corpus.lineas.length,
    entradasReconocidas: entradas.length,
    ejemploEntradas: barajar(entradas).slice(0, n).map((l) => `(${l.archivo}) ${l.texto}`),
    ejemploLineasNoReconocidas: barajar(otras).slice(0, Math.min(n, 5)).map((l) => `(${l.archivo}) ${l.texto}`),
  };
}

// ======================= SERVIDOR MCP (solo diagnóstico en /salud) =======================
// Las peticiones de la web ya NO llaman a herramientas MCP: leen los documentos directamente.
let clientePromesa = null;

async function conectarMCP() {
  if (!fs.existsSync(RUTA_SERVIDOR_MCP)) throw new Error("No se encontró server.js");
  const transporte = new StdioClientTransport({
    command: process.execPath,
    args: [RUTA_SERVIDOR_MCP],
    cwd: path.dirname(RUTA_SERVIDOR_MCP),
  });
  const cliente = new Client({ name: "puente-web-mcp", version: "3.1.0" }, { capabilities: {} });
  transporte.onclose = () => {
    clientePromesa = null;
  };
  await cliente.connect(transporte);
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

async function estadoMCP() {
  try {
    const espera = new Promise((_, rechazar) => setTimeout(() => rechazar(new Error("tiempo agotado")), 10000));
    const cliente = await Promise.race([obtenerCliente(), espera]);
    const { tools } = await cliente.listTools();
    return { conectado: true, herramientas: tools.map((t) => t.name) };
  } catch (e) {
    console.error("MCP no disponible:", e.message);
    return { conectado: false, motivo: "No se pudo iniciar o consultar el servidor MCP (la web sigue funcionando sin él)." };
  }
}

// ======================= MÓDULO: CHAT (búsqueda en los PDFs) =======================
async function moduloChat(body) {
  const texto = limpiarTexto(body.message, 500);
  if (!texto) throw err(400, "Falta el mensaje.");

  const datos = await buscarEntradas({
    consulta: texto,
    idioma: detectarIdioma(texto),
    maxPalabras: 8,
    maxPorPalabra: 3,
  });
  if (datos.estado !== "ok") return { reply: mensajeEstado(datos.estado) };

  const grupos = Object.entries(datos.resultados);
  const faltan = datos.sinResultados.length
    ? `Sin entradas para: ${datos.sinResultados.slice(0, 5).join(", ")}.`
    : "";
  if (!grupos.length) {
    return {
      reply:
        "Allillanchu / Kamisaraki. Escribe una palabra en español, quechua o aimara y te muestro lo que dicen mis documentos de referencia. " +
        faltan,
    };
  }
  const cuerpo = grupos
    .map(([palabra, lineas]) => `• ${palabra}: ${lineas.map((l) => recortar(l.texto, 120)).join(" | ")}`)
    .join("\n");
  return {
    reply: `Esto dicen mis documentos de referencia:\n${cuerpo}${faltan ? "\n" + faltan : ""}\n(Búsqueda directa en tus PDFs; no genero frases nuevas.)`,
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
  const pagina = await fetchConTiempo(`https://www.youtube.com/watch?v=${videoId}&hl=es`, { headers: cabeceras }, 15000);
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

  let bloques = [];
  try {
    bloques = await obtenerSubtitulosYouTube(id);
  } catch (e) {
    console.error("Error obteniendo subtítulos:", e.message);
  }
  if (!bloques.length) {
    return {
      subtitles: [],
      reply: "No pude obtener los subtítulos de este video (puede no tenerlos o YouTube bloqueó la consulta desde el servidor).",
    };
  }

  const datos = await buscarEntradas({
    consulta: bloques.map((b) => b.texto).join(" ").slice(0, 8000),
    idioma,
    maxPalabras: 150,
    maxPorPalabra: 1,
  });

  // Si no hay documentos, el flujo continúa: se muestran los subtítulos originales sin glosario
  const sinDocs = datos.estado !== "ok";
  const subtitles = [
    sinDocs
      ? `Aviso: ${mensajeEstado(datos.estado)} Se muestran solo los subtítulos originales.`
      : "Aviso: sin un modelo de IA no hay traducción de frases completas. Se muestran los subtítulos originales con las entradas que tus PDFs tienen para sus palabras.",
  ];
  for (const b of bloques) {
    if (sinDocs) {
      subtitles.push(`[${mmss(b.seg)}] ${b.texto}`);
      continue;
    }
    const vistas = new Set();
    const glosario = [];
    for (const tok of normalizar(b.texto).split(/\s+/)) {
      if (vistas.has(tok) || !datos.resultados[tok]) continue;
      vistas.add(tok);
      glosario.push(recortar(datos.resultados[tok][0].texto, 70));
      if (glosario.length >= 4) break;
    }
    subtitles.push(
      `[${mmss(b.seg)}] ${b.texto} → Glosario ${idioma}: ${glosario.length ? glosario.join("; ") : "sin entradas en los documentos"}`
    );
  }
  return { subtitles };
}

// ======================= MÓDULO: JUEGOS (a partir de las entradas de los PDFs) =======================
const JUEGOS_VALIDOS = ["Adivinanzas", "Crucigramas", "Memoria", "Qillqa - Desafío"];
const MENSAJE_JUEGO_SIN_DATOS =
  "No pude reconocer suficientes entradas de diccionario en tus PDFs para armar este juego. Verifica que tengan líneas como «palabra: significado».";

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
  const pedir = (cantidad, extra = {}) => entradasParaJuego({ cantidad, idioma, ...extra });
  const marca = (d) => (d.filtrado ? ` (${idioma})` : "");
  const sinDatos = (d) => (d.estado !== "ok" ? { reply: mensajeEstado(d.estado) } : null);

  if (nombre === "Adivinanzas") {
    const d = await pedir(1);
    if (sinDatos(d)) return sinDatos(d);
    const e = d.entradas[0];
    if (!e) return { reply: MENSAJE_JUEGO_SIN_DATOS };
    return {
      reply:
        `Adivinanza${marca(d)}:\n¿Qué palabra corresponde a «${e.der}»?\n` +
        `Pista: empieza con «${e.izq[0]}» y tiene ${e.izq.length} letras.\n\nRespuesta: ${e.izq}`,
    };
  }

  if (nombre === "Crucigramas") {
    const d = await pedir(4);
    if (sinDatos(d)) return sinDatos(d);
    if (d.entradas.length < 3) return { reply: MENSAJE_JUEGO_SIN_DATOS };
    const pistas = d.entradas.map((e, i) => `${i + 1}) «${e.der}» (${e.izq.length} letras)`).join("\n");
    const respuestas = d.entradas.map((e, i) => `${i + 1}) ${e.izq}`).join("\n");
    return { reply: `Mini crucigrama${marca(d)}. Pistas:\n${pistas}\n\nRespuestas:\n${respuestas}` };
  }

  if (nombre === "Memoria") {
    const d = await pedir(6);
    if (sinDatos(d)) return sinDatos(d);
    const es = d.entradas;
    if (es.length < 4) return { reply: MENSAJE_JUEGO_SIN_DATOS };
    const letras = "ABCDEF";
    const columnaB = barajar(es.map((e, i) => ({ texto: e.der, i })));
    const A = es.map((e, i) => `${i + 1}. ${e.izq}`).join("\n");
    const B = columnaB.map((x, k) => `${letras[k]}. ${x.texto}`).join("\n");
    const resp = es.map((e, i) => `${i + 1} → ${letras[columnaB.findIndex((x) => x.i === i)]}`).join("   ");
    return { reply: `Memoria${marca(d)}. Une cada palabra con su pareja.\n\nColumna A:\n${A}\n\nColumna B:\n${B}\n\nRespuestas: ${resp}` };
  }

  // Qillqa - Desafío: ordenar una frase corta; si no hay frases, ordenar las letras de una palabra
  let d = await pedir(1, { minPalabras: 2, maxPalabras: 5 });
  if (sinDatos(d)) return sinDatos(d);
  let e = d.entradas[0];
  if (e) {
    return {
      reply:
        `Qillqa - Desafío${marca(d)}:\nOrdena las palabras para formar la frase: ${desordenar(e.izq.split(/\s+/)).join(" / ")}\n` +
        `Pista: «${e.der}»\n\nRespuesta: ${e.izq}`,
    };
  }
  d = await pedir(1, { minPalabras: 1, maxPalabras: 1 });
  e = d.entradas[0];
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

// Siempre responde 200: informa el estado de los documentos y del servidor MCP sin fallar
api.get("/salud", async (req, res) => {
  const corpus = await cargarCorpus("");
  res.json({
    ok: true,
    modo: "autónomo: búsqueda directa en los PDFs, sin IA generativa",
    documentos: { estado: corpus.estado, archivos: corpus.archivos, lineas: corpus.lineas.length },
    mcp: await estadoMCP(),
  });
});

api.get("/documentos", soloAdmin, (req, res) => {
  const carpeta = carpetaDocumentos();
  if (!carpeta) return res.json({ ok: true, total: 0, archivos: [], mensaje: mensajeEstado("sin_carpeta") });
  const archivos = rutasRelativas(carpeta).map((rel) => {
    let tam = 0;
    try {
      tam = fs.statSync(path.join(carpeta, rel)).size;
    } catch {
      /* se ignora */
    }
    return { nombre: rel, tamanoKB: Math.round(tam / 1024) };
  });
  res.json({ ok: true, total: archivos.length, archivos, mensaje: archivos.length ? undefined : mensajeEstado("sin_archivos") });
});

api.get("/documento", soloAdmin, async (req, res) => {
  const nombre = String(req.query.nombre || "");
  if (!nombre) return res.status(400).json({ ok: false, error: "Falta el parámetro ?nombre=" });
  const carpeta = carpetaDocumentos();
  if (!carpeta) return res.json({ ok: true, nombre, texto: "", mensaje: mensajeEstado("sin_carpeta") });

  const completa = path.resolve(carpeta, nombre);
  if (!completa.startsWith(path.resolve(carpeta) + path.sep)) {
    return res.status(400).json({ ok: false, error: "Ruta no permitida." });
  }
  const c = await leerTexto(completa);
  if (!c) return res.json({ ok: true, nombre, texto: "", mensaje: "No se pudo leer ese archivo (no existe o no tiene texto legible)." });
  res.json({ ok: true, nombre, texto: c.texto.slice(0, 20000) });
});

// Diagnóstico: cuántas líneas de tus PDFs se reconocen como "palabra: significado"
api.get("/muestra", soloAdmin, async (req, res) => {
  res.json({ ok: true, ...(await muestraVocabulario(8)) });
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
    // Errores de la petición (400): se informan. Cualquier otro (incluido ENOENT): no se devuelve 500;
    // se responde con un mensaje y el flujo de la web continúa.
    if (e.status && e.status < 500) return res.status(e.status).json({ ok: false, error: e.message });
    console.error(`Error en módulo ${body.module}:`, e);
    const faltaArchivo = e.code === "ENOENT";
    res.json({
      reply: faltaArchivo
        ? mensajeEstado("sin_carpeta")
        : "No pude procesar la solicitud en este momento. Inténtalo de nuevo en unos segundos.",
      ...(body.module === "video_translation" ? { subtitles: [] } : {}),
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
  console.error(`Carpeta de documentos: ${carpetaDocumentos() || "NO ENCONTRADA (el sistema responderá sin vocabulario)"}`);
  console.error(`index.html: ${path.join(__dirname, "index.html")} (existe: ${fs.existsSync(path.join(__dirname, "index.html"))})`);
  if (!CLAVE_API) console.error("AVISO: sin CLAVE_API, las rutas /documentos, /documento y /muestra están deshabilitadas.");
  if (ORIGEN_PERMITIDO === "*") console.error("AVISO: CORS abierto a cualquier origen. Define ORIGEN_PERMITIDO con la dirección de tu web.");
});
