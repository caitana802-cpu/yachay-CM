console.error("servidor iniciado");
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const pdfParse = require('pdf-parse/lib/pdf-parse.js');

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HISTORIAL_PATH = path.join(__dirname, 'historial_secreto.json');
const CARPETA_DOCS = path.join(__dirname, 'documentos');
const EXT_VOCABULARIO = ['.pdf', '.txt', '.md', '.csv'];

const server = new Server(
  {
    name: "mcp-ia-autonoma",
    version: "2.0.0",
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
  for (const entrada of fs.readdirSync(carpeta, { withFileTypes: true })) {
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
    const tam = fs.statSync(path.join(carpeta, rel)).size;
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

// ======================= BASE DE VOCABULARIO (PDFs) =======================
const cacheFragmentos = new Map(); // ruta -> { mtime, fragmentos }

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

function tokensDe(texto) {
  const unicos = new Set(
    normalizar(texto)
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !PALABRAS_VACIAS.has(t))
  );
  return [...unicos];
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
  const mtime = fs.statSync(ruta).mtimeMs;
  const guardado = cacheFragmentos.get(ruta);
  if (guardado && guardado.mtime === mtime) return guardado.fragmentos;

  const ext = path.extname(ruta).toLowerCase();
  let texto = "";
  if (ext === ".pdf") {
    texto = (await pdfParse(fs.readFileSync(ruta))).text;
  } else {
    texto = fs.readFileSync(ruta, "utf8");
  }

  const fragmentos = dividirEnFragmentos(texto).map((f) => ({
    archivo: relativo,
    texto: f,
    norm: " " + normalizar(f).replace(/\s+/g, " ") + " ",
  }));
  cacheFragmentos.set(ruta, { mtime, fragmentos });
  return fragmentos;
}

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
    return "SIN_REFERENCIA: la carpeta documentos no existe en el servidor. No hay vocabulario verificado.";
  }
  const archivos = rutasRelativas(CARPETA_DOCS).filter((r) =>
    EXT_VOCABULARIO.includes(path.extname(r).toLowerCase())
  );
  if (!archivos.length) {
    return "SIN_REFERENCIA: no hay PDFs ni textos en la carpeta documentos. No hay vocabulario verificado.";
  }

  let fragmentos = [];
  for (const rel of archivos) {
    try {
      fragmentos = fragmentos.concat(await cargarFragmentos(path.join(CARPETA_DOCS, rel), rel));
    } catch (e) {
      console.error(`No se pudo leer ${rel}:`, e);
    }
  }
  if (!fragmentos.length) {
    return "SIN_REFERENCIA: no se pudo extraer texto de los documentos (¿son PDFs escaneados como imagen?).";
  }

  // Reglas y gramática
  const tokensReglas = ["gramatica", "reglas", "alfabeto", "grafia", "ortografia", "sufijo", "sufijos", "pronunciacion"];
  const idiomaNorm = normalizar(idioma).trim();
  if (idiomaNorm) tokensReglas.push(idiomaNorm);
  if (idiomaNorm === "aimara") tokensReglas.push("aymara");
  const reglas = llenarHasta(mejoresFragmentos(fragmentos, tokensReglas, 3), 1500);

  // Vocabulario relacionado con la consulta
  const tokens = tokensDe(consulta);
  const coincidencias = mejoresFragmentos(fragmentos, tokens, 40);
  const presupuestoVocab = Math.max(limite - reglas.length - 200, 800);

  let vocabulario;
  if (coincidencias.length) {
    vocabulario = llenarHasta(coincidencias, presupuestoVocab);
  } else {
    const inicios = archivos
      .map((rel) => fragmentos.find((f) => f.archivo === rel))
      .filter(Boolean);
    vocabulario =
      "SIN_COINCIDENCIAS: ninguna entrada de los documentos coincide con la consulta. " +
      "Inicio de cada documento como orientación:\n\n" +
      llenarHasta(inicios, Math.min(presupuestoVocab, 2400));
  }

  return `[VOCABULARIO RELACIONADO]\n${vocabulario}\n\n[REGLAS Y GRAMÁTICA]\n${reglas || "(Sin fragmentos de gramática identificados.)"}`;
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
        description: "Busca en los PDFs de referencia (Quechua y Aimara) los fragmentos de vocabulario más relacionados con la consulta y las reglas de gramática. Es la referencia obligatoria para traducir sin inventar palabras.",
        inputSchema: {
          type: "object",
          properties: {
            consulta: { type: "string", description: "Texto, palabra u objeto a buscar en los documentos." },
            idioma: { type: "string", description: "Quechua o Aimara (opcional)." },
            maxCaracteres: { type: "number", description: "Máximo de caracteres a devolver (1000 a 15000)." }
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
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const herramienta = request.params.name;

  if (herramienta === "consultar_vocabulario") {
    const { consulta = "", idioma = "", maxCaracteres = 6000 } = request.params.arguments || {};
    const texto = await consultarVocabulario(String(consulta).slice(0, 4000), String(idioma), maxCaracteres);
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
    const { nombre } = request.params.arguments || {};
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
    throw new Error("Herramienta no encontrada");
  }

  const { mensaje = "", imageBase64, modoCamara = false } = request.params.arguments || {};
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
});

const transport = new StdioServerTransport();
await server.connect(transport);
