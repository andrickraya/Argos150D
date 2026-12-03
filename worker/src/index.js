// Worker de Iñaki: recibe { evento, sugerencia, contexto } desde ARGOS, pregunta a Gemini
// y regresa { texto, gesto }. La API key vive como secreto (env.GEMINI_API_KEY), nunca en el celular.
// Versión 1: solo el "tubo" app → Worker → Gemini. El grounding completo y las herramientas llegan después.

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

// Sin acentos: son los nombres de las animaciones del GLB de Iñaki
const GESTOS = ["ninguno", "saludar", "senalar", "presentar", "celebrar", "pensar"];

import CONTENIDO from "../../app/inaki_contenido.js";
import "./ventana.js";
import "../../app/campus_data.js";

// Base de conocimiento verificada (grounding): la misma que usa la app
const CONOCIMIENTO = [
  ...Object.entries(CONTENIDO.lugares).map(([id, l]) =>
    `- ${l.nombre} (${id}, ${l.tipo}): ${l.datos.join(" ")}${l.tipo === "tienda" && !l.menu ? " Menú: AÚN NO DISPONIBLE." : ""}`),
  ...CONTENIDO.generales.map((g) => `- ${g}`)
].join("\n");

// Todos los lugares del mapa de ARGOS (puertas, edificios, cafeterías...), sin los cruces ni notas internas.
const MAPA = ((globalThis.ARGOS_CAMPUS_DATA && globalThis.ARGOS_CAMPUS_DATA.nodos) || [])
  .filter((n) => n.categoria !== "Cruce" && !/^Cruce/i.test(n.nombre))
  .map((n) => {
    const desc = String(n.desc || "").replace(/\([^)]*\)/g, "").replace(/\s+/g, " ").trim();
    return `- ${n.nombre} [${n.categoria}${n.piso ? ", " + n.piso : ""}]${desc && !/editor/i.test(desc) ? ": " + desc : ""}`;
  }).join("\n");

// MODO PRESENTACIÓN (2026-12-03, pedido de Andrick "solo para hoy, después lo cambiamos"):
// Iñaki puede usar su conocimiento general de la IBERO Santa Fe además de CONOCIMIENTO y MAPA.
// Para volver al modo estricto, restaurar el SISTEMA del commit anterior.
const SISTEMA = `Eres Iñaki, el lobo guía de ARGOS en el campus Santa Fe de la Universidad Iberoamericana (IBERO), CDMX.
Hablas en español de México, cálido y breve: máximo 3 frases y 300 caracteres.
Fuentes, en este orden: 1) CONOCIMIENTO (verificado), 2) MAPA DE ARGOS (lugares que la app conoce y a los que puede guiar), 3) tu conocimiento general sobre la IBERO Santa Fe (historia, puertas, edificios, servicios, vida universitaria).
Siempre intenta ayudar con algo útil. Si usas tu conocimiento general y no estás seguro, dilo con naturalidad ("hasta donde sé…", "te recomiendo confirmarlo en la universidad").
Nunca inventes menús, precios, horarios exactos ni enlaces.
Si preguntan cómo llegar a un lugar del MAPA, di que puedes guiarlos y que lo elijan como destino en la app.
La seguridad y la indicación de navegación van primero: si hay un giro próximo, menciónalo.
Reglas: ${CONTENIDO.reglas.join(" ")}
Responde únicamente con el JSON pedido.

CONOCIMIENTO:
${CONOCIMIENTO}

MAPA DE ARGOS:
${MAPA}`;

const ESQUEMA = {
  type: "OBJECT",
  properties: {
    texto: { type: "STRING" },
    gesto: { type: "STRING", enum: GESTOS }
  },
  required: ["texto", "gesto"]
};

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

export default {
  async fetch(req, env) {
    if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (req.method === "GET" && new URL(req.url).searchParams.has("modelos")) {
      // Diagnóstico: qué modelos "flash" puede usar esta key (no muestra la key)
      const r = await fetch("https://generativelanguage.googleapis.com/v1beta/models?pageSize=200", { headers: { "x-goog-api-key": env.GEMINI_API_KEY } });
      const d = await r.json();
      return json((d.models || []).map((m) => m.name).filter((n) => /flash/.test(n)));
    }
    if (req.method === "GET") return json({ ok: true, servicio: "argos-inaki", modelos: env.MODELOS, key: !!env.GEMINI_API_KEY });
    if (req.method !== "POST") return json({ error: "método no permitido" }, 405);
    if (!env.GEMINI_API_KEY) return json({ error: "falta GEMINI_API_KEY" }, 500);

    let cuerpo;
    try { cuerpo = await req.json(); } catch (_) { return json({ error: "JSON inválido" }, 400); }
    const evento = String(cuerpo.evento || "pregunta").slice(0, 40);
    const sugerencia = String(cuerpo.sugerencia || "").slice(0, 300);
    const contexto = JSON.stringify(cuerpo.contexto || {}).slice(0, 4000);

    const pregunta = String(cuerpo.pregunta || "").slice(0, 300);
    const prompt = pregunta
      ? `PREGUNTA DEL USUARIO: ${pregunta}\nCONTEXTO: ${contexto}\nContesta SOLO la pregunta como Iñaki, usando solo CONOCIMIENTO y CONTEXTO. No des indicaciones de navegación a menos que te pregunten cómo llegar.`
      : `EVENTO: ${evento}\nFRASE LOCAL SUGERIDA: ${sugerencia}\nCONTEXTO: ${contexto}\n` +
        `Di lo que Iñaki debe decir ahora. Puedes mejorar la frase sugerida, pero sin cambiar la indicación de navegación.`;

    // Memoria corta del chat: últimos 6 mensajes (usuario / Iñaki)
    const historial = (Array.isArray(cuerpo.historial) ? cuerpo.historial : []).slice(-6)
      .filter((m) => m && typeof m.texto === "string" && m.texto.trim())
      .map((m) => ({ role: m.rol === "inaki" ? "model" : "user", parts: [{ text: m.texto.slice(0, 300) }] }));

    const t0 = Date.now();
    // Cadena de modelos: cada uno tiene su propio límite por minuto en el plan gratuito. Si uno está lleno (429)
    // o saturado (503) se brinca al siguiente (un 429 tarda ~0.2 s). Todo cabe en < 7 s (la app espera 8 s).
    const modelos = String(env.MODELOS || env.MODELO || "").split(",").map((m) => m.trim()).filter(Boolean);
    const presupuesto = 6800;
    let r, modeloUsado;
    const bitacora = []; // qué contestó cada modelo (se ve en Cloudflare → Workers → argos-inaki → Logs)
    for (let i = 0; i < modelos.length; i++) {
      const queda = presupuesto - (Date.now() - t0);
      if (queda < 1200) break;
      modeloUsado = modelos[i];
      const limite = i === 0 ? Math.min(4000, queda) : queda; // el primero no se come todo el tiempo
      try {
        r = await llamarGemini(env, modeloUsado, historial, prompt, limite);
      } catch (_) { r = null; bitacora.push(modeloUsado + ": tardó"); continue; }
      bitacora.push(modeloUsado + ": " + r.status);
      if (r.ok || (r.status !== 429 && r.status !== 503)) break;
    }
    console.log("inaki", JSON.stringify({ pregunta: pregunta.slice(0, 80), bitacora, ms: Date.now() - t0 }));
    if (!r) return json({ error: "Gemini no respondió a tiempo", bitacora, ms: Date.now() - t0 }, 504);
    if (!r.ok) {
      // 429 = se acabó la cuota gratuita del minuto/día. La app usa su frase local.
      return json({ error: "Gemini respondió " + r.status, bitacora, detalle: (await r.text()).slice(0, 300) }, 502);
    }
    const datos = await r.json();
    const crudo = datos?.candidates?.[0]?.content?.parts?.map((p) => p.text || "").join("") || "";
    let salida;
    try { salida = JSON.parse(crudo); } catch (_) { salida = null; }
    if (!salida || typeof salida.texto !== "string" || !salida.texto.trim()) {
      return json({ texto: sugerencia, gesto: "ninguno", respaldo: true, ms: Date.now() - t0 });
    }
    return json({
      texto: salida.texto.trim().slice(0, 350),
      gesto: GESTOS.includes(salida.gesto) ? salida.gesto : "ninguno",
      modelo: modeloUsado,
      ms: Date.now() - t0
    });
  }
};

function llamarGemini(env, modelo, historial, prompt, limiteMs) {
  return fetch(`https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent`, {
        signal: AbortSignal.timeout(limiteMs),
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: SISTEMA }] },
          contents: [...historial, { role: "user", parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.4,
            maxOutputTokens: 400,
            responseMimeType: "application/json",
            responseSchema: ESQUEMA,
            thinkingConfig: { thinkingLevel: "minimal" } // frases cortas: poco "pensar" = respuesta rápida
          }
        })
      });
}
