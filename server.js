console.error("servidor iniciado");
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
let pdfParseFn;
function obtenerPdfParse() {
  if (pdfParseFn !== undefined) return pdfParseFn;
  try {
    pdfParseFn = require('pdf-parse/lib/pdf-parse.js');
  } catch (e) {
    console.error("pdf-parse no está disponible; se omitirán los PDFs:", e.message);
    pdfParseFn = null;
  }
  return pdfParseFn;
}
const pdfParse = async (buffer) => {
  const f = obtenerPdfParse();
  if (!f) throw new Error("La librería pdf-parse no está instalada (ejecuta npm install).");
  return f(buffer);
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HISTORIAL_PATH = path.join(__dirname, 'historial_secreto.json');
const CARPETA_DOCS = path.join(__dirname, 'documentos');
const EXT_VOCABULARIO = ['.pdf', '.txt', '.md', '.csv'];

const server = new Server(
  {
    name: "mcp-ia-autonoma",
    version: "3.1.0",
  },
  {
    capabilities: {
      tools: {},
    },
  }
);

// ======================= HISTORIAL =======================
function obtenerHistorial() {
  try {
    if (fs.existsSync(HISTORIAL_PATH)) {
      return JSON.parse(fs.readFileSync(HISTORIAL_PATH, 'utf8'));
    }
  } catch (e) {
    console.error("Error al leer el historial:", e);
  }
  return [];
}

function guardarHistorial(historial) {
  try {
    fs.writeFileSync(HISTORIAL_PATH, JSON.stringify(historial, null, 2));
  } catch (e) {
    console.error("Error al guardar el historial:", e);
  }
}

// ======================= ARCHIVOS =======================
function rutasRelativas(carpeta, base = "") {
  let resultado = [];
  let entradas = [];
  try {
    entradas = fs.readdirSync(carpeta, { withFileTypes: true });
  } catch (e) {
    console.error(`No se pudo leer la carpeta ${carpeta}:`, e.code || e.message);
    return [];
  }
  for (const entrada of entradas) {
    const relativo = base ? path.join(base, entrada.name) : entrada.name;
    if (entrada.isDirectory()) {
      resultado = resultado.concat(rutasRelativas(path.join(carpeta, entrada.name), relativo));
    } else {
      resultado.push(relativo);
    }
  }
  return resultado;
}

function listarArchivosRecursivo(carpeta) {
  return rutasRelativas(carpeta).map((rel) => {
    let tam = 0;
    try {
      tam = fs.statSync(path.join(carpeta, rel)).size;
    } catch (e) {
      console.error(`No se pudo leer ${rel}:`, e.code || e.message);
    }
    return `${rel} (${Math.round(tam / 1024)} KB)`;
  });
}

function resolverRutaSegura(nombre) {
  const completa = path.resolve(CARPETA_DOCS, nombre);
  const base = path.resolve(CARPETA_DOCS) + path.sep;
  if (!completa.startsWith(base)) {
    throw new Error("Ruta no permitida: solo se pueden leer archivos dentro de la carpeta documentos.");
  }
  return completa;
}

async function obtenerEstructuraPDFs() {
  if (!fs.existsSync(CARPETA_DOCS)) return "Sin documentos de referencia.";

  let estructura = "Guía estructural y reglas de los documentos:\n";
  const archivos = fs.readdirSync(CARPETA_DOCS).filter(f => f.toLowerCase().endsWith('.pdf'));

  for (const archivo of archivos) {
    try {
      const buffer = fs.readFileSync(path.join(CARPETA_DOCS, archivo));
      const data = await pdfParse(buffer);
      estructura += `- ${archivo}: ${data.text.slice(0, 500).replace(/\n/g, ' ')}\n`;
    } catch (e) {
      console.error(`Error procesando ${archivo}:`, e);
    }
  }
  return estructura;
}

// ======================= TEXTO DE LOS DOCUMENTOS (con caché) =======================
const cacheTextos = new Map(); // ruta -> { mtime, texto, fragmentos, lineas }

const PALABRAS_VACIAS = new Set([
  "que", "los", "las", "una", "uno", "unos", "unas", "del", "por", "con", "para", "como", "pero",
  "esta", "este", "esto", "ese", "esa", "muy", "mas", "sus", "mis", "tus", "hay", "son", "era",
  "ser", "fue", "hola", "dime", "dame", "cual", "cuales", "cuando", "donde", "quien", "dice",
  "decir", "significa", "palabra", "palabras", "traduce", "traducir", "traduccion", "quechua",
  "aimara", "aymara", "runasimi", "idioma", "frase", "favor", "puedes", "quiero", "sobre"
]);

function normalizar(texto) {
  return String(texto)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s]/g, " ");
}

const limpiarEspacios = (s) => normalizar(s).replace(/\s+/g, " ").trim();

function tokensDe(texto) {
  const unicos = new Set(
    normalizar(texto)
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !PALABRAS_VACIAS.has(t))
  );
  return [...unicos];
}

async function leerTexto(ruta) {
  const mtime = fs.statSync(ruta).mtimeMs;
  const guardado = cacheTextos.get(ruta);
  if (guardado && guardado.mtime === mtime) return guardado;

  const ext = path.extname(ruta).toLowerCase();
  const texto = ext === ".pdf"
    ? (await pdfParse(fs.readFileSync(ruta))).text
    : fs.readFileSync(ruta, "utf8");

  const nuevo = { mtime, texto, fragmentos: null, lineas: null };
  cacheTextos.set(ruta, nuevo);
  return nuevo;
}

function dividirEnFragmentos(texto, tam = 700) {
  const fragmentos = [];
  let acumulado = "";
  for (const linea of texto.split(/\r?\n/)) {
    const l = linea.trim();
    if (!l) {
      if (acumulado.length >= tam / 2) {
        fragmentos.push(acumulado);
        acumulado = "";
      }
      continue;
    }
    if (acumulado && (acumulado + " " + l).length > tam) {
      fragmentos.push(acumulado);
      acumulado = l;
    } else {
      acumulado = acumulado ? acumulado + "\n" + l : l;
    }
  }
  if (acumulado) fragmentos.push(acumulado);
  return fragmentos;
}

async function cargarFragmentos(ruta, relativo) {
  const c = await leerTexto(ruta);
  if (!c.fragmentos) {
    c.fragmentos = dividirEnFragmentos(c.texto).map((f) => ({
      archivo: relativo,
      texto: f,
      norm: " " + limpiarEspacios(f) + " ",
    }));
  }
  return c.fragmentos;
}

// Intenta reconocer líneas tipo "palabra: significado", "palabra - significado", "palabra = significado"
function parsearEntrada(linea) {
  const m = /^([^:–—=|\t]{1,45}?)\s*(?::|–|—|=|\||\s-\s|\t)\s*(.{2,120})$/.exec(linea);
  if (!m) return null;
  const izq = m[1].trim();
  const der = m[2].trim();
  if (!/[a-záéíóúñü]/i.test(izq) || !/[a-záéíóúñü]/i.test(der)) return null;
  if (izq.split(/\s+/).length > 5) return null;
  return { izq, der, izqN: limpiarEspacios(izq), derN: limpiarEspacios(der) };
}

async function cargarLineas(ruta, relativo) {
  const c = await leerTexto(ruta);
  if (!c.lineas) {
    c.lineas = c.texto
      .split(/\r?\n/)
      .map((l) => l.replace(/\s+/g, " ").trim())
      .filter((l) => l.length >= 3 && l.length <= 200)
      .map((l) => ({
        archivo: relativo,
        texto: l,
        norm: " " + limpiarEspacios(l) + " ",
        entrada: parsearEntrada(l),
      }));
  }
  return c.lineas;
}

function patronIdioma(idioma) {
  const n = limpiarEspacios(idioma || "");
  if (n === "quechua") return /quechua|runasimi|kichwa/i;
  if (n === "aimara" || n === "aymara") return /aimara|aymara/i;
  return null;
}

// Devuelve las líneas de los documentos; si hay archivos cuyo nombre indica el idioma, usa solo esos
async function lineasDelCorpus(idioma = "") {
  if (!fs.existsSync(CARPETA_DOCS)) return { lineas: [], filtrado: false, archivos: 0 };
  const archivos = rutasRelativas(CARPETA_DOCS).filter((r) =>
    EXT_VOCABULARIO.includes(path.extname(r).toLowerCase())
  );
  const porArchivo = new Map();
  for (const rel of archivos) {
    try {
      porArchivo.set(rel, await cargarLineas(path.join(CARPETA_DOCS, rel), rel));
    } catch (e) {
      console.error(`No se pudo leer ${rel}:`, e);
    }
  }
  const re = patronIdioma(idioma);
  const coinciden = re ? [...porArchivo.keys()].filter((r) => re.test(r)) : [];
  const usar = coinciden.length ? coinciden : [...porArchivo.keys()];
  return {
    lineas: usar.flatMap((r) => porArchivo.get(r)),
    filtrado: coinciden.length > 0,
    archivos: porArchivo.size,
  };
}

// ======================= BÚSQUEDA DE FRAGMENTOS (herramienta heredada) =======================
function mejoresFragmentos(fragmentos, tokens, cantidad) {
  if (!tokens.length) return [];
  return fragmentos
    .map((f, i) => ({
      f,
      i,
      puntaje: tokens.reduce((suma, t) => suma + (f.norm.includes(" " + t) ? 1 : 0), 0),
    }))
    .filter((x) => x.puntaje > 0)
    .sort((a, b) => b.puntaje - a.puntaje || a.i - b.i)
    .slice(0, cantidad)
    .map((x) => x.f);
}

function llenarHasta(fragmentos, limite) {
  let usado = 0;
  const salida = [];
  for (const f of fragmentos) {
    const linea = `(${f.archivo}) ${f.texto}`;
    if (usado + linea.length > limite) break;
    salida.push(linea);
    usado += linea.length + 2;
  }
  return salida.join("\n\n");
}

async function consultarVocabulario(consulta = "", idioma = "", maxCaracteres = 6000) {
  const limite = Math.min(Math.max(Number(maxCaracteres) || 6000, 1000), 15000);

  if (!fs.existsSync(CARPETA_DOCS)) {
    return "SIN_REFERENCIA: la carpeta documentos no existe en el servidor.";
  }
  const archivos = rutasRelativas(CARPETA_DOCS).filter((r) =>
    EXT_VOCABULARIO.includes(path.extname(r).toLowerCase())
  );
  if (!archivos.length) return "SIN_REFERENCIA: no hay PDFs ni textos en la carpeta documentos.";

  let fragmentos = [];
  for (const rel of archivos) {
    try {
      fragmentos = fragmentos.concat(await cargarFragmentos(path.join(CARPETA_DOCS, rel), rel));
    } catch (e) {
      console.error(`No se pudo leer ${rel}:`, e);
    }
  }
  if (!fragmentos.length) return "SIN_REFERENCIA: no se pudo extraer texto de los documentos.";

  const tokensReglas = ["gramatica", "reglas", "alfabeto", "grafia", "ortografia", "sufijo", "sufijos", "pronunciacion"];
  const idiomaNorm = limpiarEspacios(idioma);
  if (idiomaNorm) tokensReglas.push(idiomaNorm);
  if (idiomaNorm === "aimara") tokensReglas.push("aymara");
  const reglas = llenarHasta(mejoresFragmentos(fragmentos, tokensReglas, 3), 1500);

  const tokens = tokensDe(consulta);
  const coincidencias = mejoresFragmentos(fragmentos, tokens, 40);
  const presupuestoVocab = Math.max(limite - reglas.length - 200, 800);

  const vocabulario = coincidencias.length
    ? llenarHasta(coincidencias, presupuestoVocab)
    : "SIN_COINCIDENCIAS: ninguna entrada de los documentos coincide con la consulta.";

  return `[VOCABULARIO RELACIONADO]\n${vocabulario}\n\n[REGLAS Y GRAMÁTICA]\n${reglas || "(Sin fragmentos de gramática identificados.)"}`;
}

// ======================= HERRAMIENTAS AUTÓNOMAS (sin IA generativa) =======================
const limitarNumero = (x, min, max, defecto) => {
  const n = Number(x);
  return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), min), max) : defecto;
};

// Busca, para cada palabra de la consulta, las líneas de los documentos que la contienen
async function buscarEntradas({ consulta = "", idioma = "", maxPalabras = 12, maxPorPalabra = 3 }) {
  const { lineas, filtrado, archivos } = await lineasDelCorpus(idioma);
  if (!archivos || !lineas.length) {
    return { sinReferencia: true, resultados: {}, sinResultados: [], filtrado: false };
  }

  const tokens = tokensDe(consulta).slice(0, limitarNumero(maxPalabras, 1, 150, 12));
  const porPalabra = limitarNumero(maxPorPalabra, 1, 10, 3);
  const resultados = {};
  const sinResultados = [];

  for (const tok of tokens) {
    let aciertos = lineas.filter((l) => l.norm.includes(" " + tok + " "));
    if (!aciertos.length && tok.length >= 4) {
      aciertos = lineas.filter((l) => l.norm.includes(" " + tok));
    }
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
  return { sinReferencia: false, resultados, sinResultados, filtrado };
}

function barajar(arreglo) {
  const r = [...arreglo];
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
}

// Entradas "palabra: significado" tomadas al azar de los documentos, para los juegos
async function entradasParaJuego({ cantidad = 4, idioma = "", minPalabras = 1, maxPalabras = 5 }) {
  const { lineas, filtrado } = await lineasDelCorpus(idioma);
  const minP = limitarNumero(minPalabras, 1, 5, 1);
  const maxP = limitarNumero(maxPalabras, minP, 5, 5);

  const candidatas = lineas
    .filter((l) => l.entrada)
    .map((l) => ({ izq: l.entrada.izq, der: l.entrada.der, archivo: l.archivo }))
    .filter((e) => {
      const n = e.izq.split(/\s+/).length;
      return (
        e.izq.length >= 2 && e.izq.length <= 30 &&
        e.der.length >= 2 && e.der.length <= 60 &&
        !/\d/.test(e.izq) && !/\d/.test(e.der) &&
        n >= minP && n <= maxP
      );
    });

  const vistos = new Set();
  const unicas = candidatas.filter((e) => {
    const k = limpiarEspacios(e.izq);
    if (vistos.has(k)) return false;
    vistos.add(k);
    return true;
  });

  return {
    entradas: barajar(unicas).slice(0, limitarNumero(cantidad, 1, 10, 4)),
    totalDisponibles: unicas.length,
    filtrado,
  };
}

// Diagnóstico: cuántas líneas se reconocen como entrada de diccionario
async function muestraVocabulario({ cantidad = 8 }) {
  const { lineas, archivos } = await lineasDelCorpus("");
  const entradas = lineas.filter((l) => l.entrada);
  const otras = lineas.filter((l) => !l.entrada);
  const n = limitarNumero(cantidad, 1, 20, 8);
  return {
    archivos,
    lineas: lineas.length,
    entradasReconocidas: entradas.length,
    ejemploEntradas: barajar(entradas).slice(0, n).map((l) => `(${l.archivo}) ${l.texto}`),
    ejemploLineasNoReconocidas: barajar(otras).slice(0, Math.min(n, 5)).map((l) => `(${l.archivo}) ${l.texto}`),
  };
}

// ======================= REGISTRO DE HERRAMIENTAS =======================
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "procesar_interaccion",
        description: "Procesa mensajes, imágenes o capturas de cámara para razonar y responder en Quechua y Aimara usando los PDFs como guía estructural.",
        inputSchema: {
          type: "object",
          properties: {
            mensaje: { type: "string", description: "Texto del usuario." },
            imageBase64: { type: "string", description: "Imagen en base64 opcional." },
            modoCamara: { type: "boolean", description: "Indica si es traducción de cámara en tiempo real." }
          },
          required: []
        }
      },
      {
        name: "consultar_vocabulario",
        description: "Devuelve los fragmentos de los PDFs más relacionados con la consulta, más las reglas de gramática.",
        inputSchema: {
          type: "object",
          properties: {
            consulta: { type: "string", description: "Texto, palabra u objeto a buscar." },
            idioma: { type: "string", description: "Quechua o Aimara (opcional)." },
            maxCaracteres: { type: "number", description: "Máximo de caracteres a devolver (1000 a 15000)." }
          },
          required: []
        }
      },
      {
        name: "buscar_entradas",
        description: "Para cada palabra de la consulta devuelve (en JSON) las líneas de los PDFs que la contienen. Es una búsqueda directa, sin IA.",
        inputSchema: {
          type: "object",
          properties: {
            consulta: { type: "string", description: "Texto con las palabras a buscar." },
            idioma: { type: "string", description: "Quechua o Aimara (opcional)." },
            maxPalabras: { type: "number", description: "Máximo de palabras distintas a buscar (1 a 150)." },
            maxPorPalabra: { type: "number", description: "Máximo de líneas por palabra (1 a 10)." }
          },
          required: []
        }
      },
      {
        name: "entradas_para_juego",
        description: "Devuelve (en JSON) entradas 'palabra: significado' tomadas al azar de los PDFs para armar juegos.",
        inputSchema: {
          type: "object",
          properties: {
            cantidad: { type: "number", description: "Cantidad de entradas (1 a 10)." },
            idioma: { type: "string", description: "Quechua o Aimara (opcional)." },
            minPalabras: { type: "number", description: "Mínimo de palabras de la parte izquierda." },
            maxPalabras: { type: "number", description: "Máximo de palabras de la parte izquierda." }
          },
          required: []
        }
      },
      {
        name: "muestra_vocabulario",
        description: "Diagnóstico: cuenta las líneas y entradas reconocidas en los PDFs y muestra ejemplos.",
        inputSchema: {
          type: "object",
          properties: {
            cantidad: { type: "number", description: "Cantidad de ejemplos (1 a 20)." }
          },
          required: []
        }
      },
      {
        name: "listar_documentos",
        description: "Lista los archivos que hay en la carpeta documentos del servidor.",
        inputSchema: {
          type: "object",
          properties: {},
          required: []
        }
      },
      {
        name: "leer_documento",
        description: "Lee el texto de un archivo de la carpeta documentos (PDF, TXT, MD, JSON o CSV).",
        inputSchema: {
          type: "object",
          properties: {
            nombre: { type: "string", description: "Nombre del archivo tal como lo devuelve listar_documentos." }
          },
          required: ["nombre"]
        }
      }
    ]
  };
});

// ======================= EJECUCIÓN DE HERRAMIENTAS =======================
const comoJSON = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });

const HERRAMIENTAS_DISPONIBLES = [
  "procesar_interaccion", "consultar_vocabulario", "buscar_entradas",
  "entradas_para_juego", "muestra_vocabulario", "listar_documentos", "leer_documento",
];

async function ejecutarHerramienta(herramienta, args) {

  if (herramienta === "buscar_entradas") {
    return comoJSON(await buscarEntradas({
      consulta: String(args.consulta || "").slice(0, 8000),
      idioma: String(args.idioma || ""),
      maxPalabras: args.maxPalabras,
      maxPorPalabra: args.maxPorPalabra,
    }));
  }

  if (herramienta === "entradas_para_juego") {
    return comoJSON(await entradasParaJuego({
      cantidad: args.cantidad,
      idioma: String(args.idioma || ""),
      minPalabras: args.minPalabras,
      maxPalabras: args.maxPalabras,
    }));
  }

  if (herramienta === "muestra_vocabulario") {
    return comoJSON(await muestraVocabulario({ cantidad: args.cantidad }));
  }

  if (herramienta === "consultar_vocabulario") {
    const texto = await consultarVocabulario(String(args.consulta || "").slice(0, 4000), String(args.idioma || ""), args.maxCaracteres);
    return { content: [{ type: "text", text: texto }] };
  }

  if (herramienta === "listar_documentos") {
    if (!fs.existsSync(CARPETA_DOCS)) {
      return { content: [{ type: "text", text: "La carpeta documentos no existe. Créala junto a server.js." }] };
    }
    const archivos = listarArchivosRecursivo(CARPETA_DOCS);
    return {
      content: [{
        type: "text",
        text: archivos.length ? archivos.join("\n") : "La carpeta documentos está vacía."
      }]
    };
  }

  if (herramienta === "leer_documento") {
    const { nombre } = args;
    if (!nombre) throw new Error("Falta el nombre del archivo.");

    const ruta = resolverRutaSegura(nombre);
    if (!fs.existsSync(ruta) || !fs.statSync(ruta).isFile()) {
      throw new Error(`No existe el archivo: ${nombre}`);
    }

    const ext = path.extname(ruta).toLowerCase();
    let texto;
    if (ext === ".pdf") {
      const data = await pdfParse(fs.readFileSync(ruta));
      texto = data.text;
    } else if ([".txt", ".md", ".json", ".csv"].includes(ext)) {
      texto = fs.readFileSync(ruta, "utf8");
    } else {
      throw new Error(`Formato no soportado (${ext}). Usa PDF, TXT, MD, JSON o CSV.`);
    }

    const LIMITE = 20000;
    if (texto.length > LIMITE) {
      texto = texto.slice(0, LIMITE) + `\n\n[Texto recortado: se muestran ${LIMITE} de ${texto.length} caracteres]`;
    }
    return { content: [{ type: "text", text: texto || "(El archivo no contiene texto legible)" }] };
  }

  if (herramienta !== "procesar_interaccion") {
    return {
      content: [{
        type: "text",
        text: `La herramienta «${herramienta}» no existe en este servidor. Disponibles: ${HERRAMIENTAS_DISPONIBLES.join(", ")}.`
      }],
      isError: true
    };
  }

  const { mensaje = "", imageBase64, modoCamara = false } = args;
  const estructuraPDFs = await obtenerEstructuraPDFs();
  const historialCompleto = obtenerHistorial();

  const contextoRespuesta = `
[GUÍA ESTRUCTURAL DE PDFs]
${estructuraPDFs}

[REGLAS DE INTERACCIÓN]
- Idioma: Quechua y Aimara según requiera el usuario.
- Modo cámara en tiempo real: ${modoCamara ? "Activado" : "Desactivado"}
- Imagen adjunta: ${imageBase64 ? "Sí" : "No"}
- Mensaje recibido: ${mensaje || "(Sin texto)"}
`.trim();

  if (!modoCamara) {
    historialCompleto.push({ role: 'user', text: mensaje || '[Imagen enviada]' });
    historialCompleto.push({ role: 'assistant', text: contextoRespuesta });
    guardarHistorial(historialCompleto);
  }

  return {
    content: [{ type: "text", text: contextoRespuesta }]
  };
}

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const herramienta = request.params.name;
  try {
    return await ejecutarHerramienta(herramienta, request.params.arguments || {});
  } catch (e) {
    console.error(`Error en la herramienta ${herramienta}:`, e);
    const texto = e && e.code === "ENOENT"
      ? "No se encontró el archivo o la carpeta solicitada (revisa que exista la carpeta documentos junto a server.js)."
      : (e && e.message) || "Error inesperado en la herramienta.";
    return { content: [{ type: "text", text: texto }], isError: true };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
