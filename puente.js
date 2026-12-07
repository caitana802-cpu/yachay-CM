import express from "express";
import cors from "cors";
import path from "path";
import fs from "fs";
import { fileURLToPath } from "url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ================= CONFIGURACIÓN =================
const PUERTO = process.env.PORT || 3000; // Render define PORT automáticamente
const HOST = process.env.HOST || "0.0.0.0"; // escucha conexiones externas (necesario en Render)
const ORIGEN_PERMITIDO = process.env.ORIGEN_PERMITIDO || "*"; // ej: https://tu-web.com
const CLAVE_API = process.env.CLAVE_API || ""; // si la defines, la web debe enviarla en x-api-key

// Busca server.js: primero la variable RUTA_SERVIDOR_MCP y luego rutas habituales
const CANDIDATAS_MCP = [
  process.env.RUTA_SERVIDOR_MCP,
  path.join(__dirname, "server.js"),
  path.join(__dirname, "..", "server.js"),
  path.join(__dirname, "..", "servidor.mcp", "server.js"),
  "C:\\Users\\tecnologiam\\Downloads\\servidor.mcp\\server.js",
].filter(Boolean);
const RUTA_SERVIDOR_MCP =
  CANDIDATAS_MCP.find((r) => fs.existsSync(r)) || CANDIDATAS_MCP[0];
// =================================================

let clientePromesa = null;

// Conecta con el servidor MCP (lo inicia como proceso hijo y habla por stdio)
async function conectarMCP() {
  const transporte = new StdioClientTransport({
    command: process.execPath, // el mismo node que ejecuta este archivo
    args: [RUTA_SERVIDOR_MCP],
    cwd: path.dirname(RUTA_SERVIDOR_MCP),
  });

  const cliente = new Client(
    { name: "puente-web-mcp", version: "1.0.0" },
    { capabilities: {} }
  );

  // Si el servidor MCP se cae, se reconecta en la siguiente petición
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

// Llama a una herramienta MCP y devuelve su texto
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

// ================= SERVIDOR HTTP =================
const app = express();
app.set("json spaces", 2); // JSON legible en el navegador
app.use(cors({ origin: ORIGEN_PERMITIDO }));
app.use(express.json({ limit: "20mb" }));

// Protección opcional con clave
app.use((req, res, next) => {
  if (CLAVE_API && req.header("x-api-key") !== CLAVE_API) {
    return res.status(401).json({ ok: false, error: "Clave de API inválida." });
  }
  next();
});

// Página de inicio: muestra qué URLs puedes abrir
app.get("/", (req, res) => {
  res.json({
    ok: true,
    mensaje: "Puente web-MCP funcionando.",
    rutas: {
      salud: "GET /salud",
      listar_documentos: "GET /documentos",
      leer_documento: "GET /documento?nombre=archivo.pdf",
      procesar_interaccion: "POST /interaccion",
    },
    nota: "Todas las rutas también funcionan con el prefijo /api (ej. /api/documentos).",
  });
});

// Rutas de la API (se montan en "/" y en "/api")
const api = express.Router();

// Comprueba que el puente y el servidor MCP responden
api.get("/salud", async (req, res) => {
  try {
    const cliente = await obtenerCliente();
    const { tools } = await cliente.listTools();
    res.json({ ok: true, herramientas: tools.map((t) => t.name) });
  } catch (e) {
    console.error("Error en /salud:", e);
    res.status(502).json({ ok: false, error: e.message });
  }
});

// GET /documentos  ->  herramienta MCP "listar_documentos"
api.get("/documentos", async (req, res) => {
  try {
    const texto = await llamarHerramienta("listar_documentos");
    const archivos = texto
      .split("\n")
      .map((linea) => linea.match(/^(.*) \((\d+) KB\)$/))
      .filter(Boolean)
      .map((m) => ({ nombre: m[1], tamanoKB: Number(m[2]) }));
    res.json({
      ok: true,
      total: archivos.length,
      archivos,
      mensaje: archivos.length ? undefined : texto,
    });
  } catch (e) {
    console.error("Error en /documentos:", e);
    res.status(502).json({ ok: false, error: e.message });
  }
});

// GET /documento?nombre=archivo.pdf  ->  herramienta MCP "leer_documento"
api.get("/documento", async (req, res) => {
  const nombre = req.query.nombre;
  if (!nombre) {
    return res.status(400).json({ ok: false, error: "Falta el parámetro ?nombre=" });
  }
  try {
    const texto = await llamarHerramienta("leer_documento", { nombre });
    res.json({ ok: true, nombre, texto });
  } catch (e) {
    console.error("Error en /documento:", e);
    res.status(502).json({ ok: false, error: e.message });
  }
});

// POST /interaccion  ->  herramienta MCP "procesar_interaccion"
api.post("/interaccion", async (req, res) => {
  const { mensaje = "", imageBase64, modoCamara = false } = req.body || {};
  try {
    const texto = await llamarHerramienta("procesar_interaccion", {
      mensaje,
      imageBase64,
      modoCamara,
    });
    res.json({ ok: true, texto });
  } catch (e) {
    console.error("Error en /interaccion:", e);
    res.status(502).json({ ok: false, error: e.message });
  }
});

app.use("/api", api);
app.use("/", api);

// Cualquier otra ruta: respuesta clara en lugar de "Cannot GET"
app.use((req, res) => {
  res.status(404).json({
    ok: false,
    error: `Ruta no encontrada: ${req.method} ${req.path}`,
    prueba_con: ["/", "/salud", "/documentos"],
  });
});

app.listen(PUERTO, HOST, () => {
  console.error(`Puente web-MCP escuchando en http://${HOST}:${PUERTO}`);
  console.error(`Servidor MCP: ${RUTA_SERVIDOR_MCP} (existe: ${fs.existsSync(RUTA_SERVIDOR_MCP)})`);
  if (HOST === "0.0.0.0" && !CLAVE_API) {
    console.error("AVISO: el puente es accesible desde internet y no tiene CLAVE_API. Cualquiera podría leer tus documentos.");
  }
});
