// campus_data.js escribe en window.ARGOS_CAMPUS_DATA; en el Worker no existe window, así que se apunta a globalThis.
// Este módulo se importa ANTES que campus_data.js.
globalThis.window = globalThis;
