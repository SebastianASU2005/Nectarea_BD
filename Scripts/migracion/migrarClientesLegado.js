// Scripts/migracion/migrarClientesLegado.js
// =============================================================================
// MIGRACIÓN DE CLIENTES DEL SISTEMA ANTERIOR (planes de ahorro en curso)
// =============================================================================
//
// Carga en la base de datos, a partir de un archivo JSON:
//   1. Los proyectos mensuales (con su cuota mensual real y su estado "En proceso").
//   2. Los usuarios (clientes) — o los vincula si ya se registraron solos.
//   3. Las suscripciones de cada cliente, con su adhesión.
//   4. Las cuotas de adhesión y mensuales YA PAGADAS antes del sistema, en estado
//      "forzado" (el sistema las cuenta como pagadas: el cliente no las vuelve a pagar).
//   5. Las cuotas adeudadas (si las hay), como "pendiente".
//
// A partir de ahí el sistema sigue solo: el cron del día 1 genera la siguiente cuota
// de cada suscripción, igual que para cualquier cliente nuevo.
//
// SEGURIDAD
//   • Por defecto es una SIMULACIÓN: hace todo dentro de una transacción y la deshace
//     al final. Solo escribe de verdad con --aplicar.
//   • Valida TODO el archivo antes de escribir nada. Ante cualquier error no toca la base.
//   • Todo o nada: si algo falla a mitad de camino, se revierte completo.
//   • Idempotente: se puede ejecutar varias veces. Lo ya migrado (registrado en la tabla
//     `migracion_legado`) se saltea; solo se crea lo que falta.
//   • No envía correos ni mensajes a los clientes.
//
// USO (desde la carpeta raíz del backend)
//   node Scripts/migracion/migrarClientesLegado.js --archivo=Scripts/migracion/datos.json
//   node Scripts/migracion/migrarClientesLegado.js --archivo=... --aplicar
//   node Scripts/migracion/migrarClientesLegado.js --archivo=... --no-crear-usuarios [--aplicar]
//
//   node Scripts/migracion/migrarClientesLegado.js --iniciar=LTP02[,OTRO] [--aplicar]
//
//   --iniciar=REF        Pasa a "En proceso" proyectos migrados que se cargaron con
//                        "en_espera": true. A diferencia del botón "Iniciar" del admin, NO
//                        envía el correo masivo de "el proyecto comenzó" y conserva la fecha
//                        de inicio real y los meses restantes. Desde el siguiente día 1 el
//                        cron genera las cuotas de todos sus suscriptores.
//
//   --deshacer=REF       Borra lo que cargó la migración para una suscripción (ref de la
//                        suscripción, p. ej. LTP-02/A-01) o para todas las de un proyecto
//                        (ref del proyecto, p. ej. LTP02), para volver a cargarlas. Se niega
//                        si el cliente ya operó en el sistema (pagos por pasarela, contrato
//                        firmado, pujas, bajas). Conserva el usuario y el proyecto.
//
//   --actualizar-montos  Para suscripciones YA migradas: reemplaza el monto de cada cuota
//                        pagada por el de 'montos_cuotas_pagadas' (cuando llegan los montos
//                        reales después de la carga) y recalcula el total pagado.
//
//   --no-crear-usuarios  Solo vincula clientes que YA tienen cuenta (buscados por DNI y
//                        luego por email). Los que no se registraron quedan "pendientes"
//                        y se migran en una próxima ejecución.
//
// Ver Scripts/migracion/LEEME.md para el formato del archivo y el paso a paso.
// =============================================================================

require("dotenv").config();
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const { sequelize } = require("../../config/database");
const configureAssociations = require("../../models/associations");
const Usuario = require("../../models/usuario");
const Proyecto = require("../../models/proyecto");
const CuotaMensual = require("../../models/CuotaMensual");
const SuscripcionProyecto = require("../../models/suscripcion_proyecto");
const Adhesion = require("../../models/adhesion");
const PagoAdhesion = require("../../models/PagoAdhesion");
const Pago = require("../../models/pago");
const authService = require("../../services/auth.service");
const auditService = require("../../services/audit.service");
const cuotaMensualService = require("../../services/cuota_mensual.service");
const resumenCuentaService = require("../../services/resumen_cuenta.service");

// -----------------------------------------------------------------------------
// Constantes del negocio (deben coincidir con services/adhesion.service.js)
// -----------------------------------------------------------------------------
const PORCENTAJE_ADHESION = 4.0;
const PLANES_ADHESION = { contado: 1, "3_cuotas": 3, "6_cuotas": 6, exenta: 1 };
const MOTIVO_BASE = "Migración: pagado antes del sistema";

// -----------------------------------------------------------------------------
// Argumentos
// -----------------------------------------------------------------------------
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const opt = (name) => {
  const a = args.find((x) => x.startsWith(`--${name}=`));
  return a ? a.slice(name.length + 3) : null;
};
const APLICAR = flag("aplicar");
const CREAR_USUARIOS = !flag("no-crear-usuarios");
const ACTUALIZAR_MONTOS = flag("actualizar-montos");
const DESHACER = opt("deshacer")
  ? opt("deshacer").split(",").map((x) => x.trim()).filter(Boolean)
  : null;
const ARCHIVO = opt("archivo") || "Scripts/migracion/datos.json";
const INICIAR = opt("iniciar")
  ? opt("iniciar").split(",").map((x) => x.trim()).filter(Boolean)
  : null;

// -----------------------------------------------------------------------------
// Utilidades de fechas (solo "YYYY-MM-DD", sin zonas horarias)
// -----------------------------------------------------------------------------
const RE_FECHA = /^(\d{4})-(\d{2})-(\d{2})$/;
const esFecha = (s) => {
  if (typeof s !== "string" || !RE_FECHA.test(s)) return false;
  const [y, m, d] = s.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
};
const partes = (s) => s.split("-").map(Number); // [y, m(1-12), d]
const indiceMes = (s) => {
  const [y, m] = partes(s);
  return y * 12 + (m - 1);
};
const dia10DeIndice = (idx) => {
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  return `${y}-${String(m).padStart(2, "0")}-10`;
};
/** Día 10 del mes de `s` desplazado `k` meses. */
const dia10 = (s, k = 0) => dia10DeIndice(indiceMes(s) + k);
/** Igual que pago.service._getProximoVencimientoBase(), pero respecto de `hoy`. */
const proximoVencimiento = (hoy) => {
  const [, , d] = partes(hoy);
  return d > 10 ? dia10(hoy, 1) : dia10(hoy, 0);
};
const hoyLocal = () => new Date().toLocaleDateString("en-CA", { timeZone: "America/Argentina/Buenos_Aires" });
const aDate = (s) => new Date(`${s}T12:00:00`);

// -----------------------------------------------------------------------------
// Utilidades varias
// -----------------------------------------------------------------------------
const round2 = (n) => Math.round(n * 100) / 100;
/** Acepta 10, "10", "10.5", "10,5", "1.234,56". */
const num = (v) => {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "number") return v;
  let s = String(v).trim().replace(/\s|\$/g, "");
  if (s.includes(",")) s = s.replace(/\./g, "").replace(",", ".");
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
};
const entero = (v, def = 0) => {
  const n = num(v);
  if (n === null) return def;
  return Number.isInteger(n) ? n : NaN;
};
/**
 * Porcentaje SIEMPRE escrito como en el panel de admin: 70 = 70 %, 1 = 1 %, 0.5 = 0,5 %.
 * El sistema lo guarda como fracción (0.70). Fuera de 0–100 → NaN (error de validación).
 */
const fraccion = (v) => {
  const n = num(v);
  if (n === null || Number.isNaN(n)) return n;
  if (n < 0 || n > 100) return NaN;
  return n / 100;
};
const texto = (v) => (v === null || v === undefined ? "" : String(v).trim());
const dniNorm = (v) => texto(v).replace(/[.\s-]/g, "");
const emailNorm = (v) => texto(v).toLowerCase();
const RE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const siNo = (v, def) => {
  if (v === undefined || v === null || v === "") return def;
  if (typeof v === "boolean") return v;
  return ["si", "sí", "true", "1", "s", "yes"].includes(String(v).trim().toLowerCase());
};

const C = {
  ok: (s) => `\x1b[32m${s}\x1b[0m`,
  warn: (s) => `\x1b[33m${s}\x1b[0m`,
  err: (s) => `\x1b[31m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
};
const LINEA = "━".repeat(72);

// =============================================================================
// 1. LECTURA Y VALIDACIÓN DEL ARCHIVO (sin tocar la base)
// =============================================================================
function leerArchivo() {
  const ruta = path.resolve(process.cwd(), ARCHIVO);
  if (!fs.existsSync(ruta)) {
    throw new Error(`No se encontró el archivo de datos: ${ruta}`);
  }
  try {
    return { ruta, datos: JSON.parse(fs.readFileSync(ruta, "utf8").replace(/^﻿/, "")) };
  } catch (e) {
    throw new Error(`El archivo ${ruta} no es un JSON válido: ${e.message}`);
  }
}

function validarYNormalizar(datos) {
  const errores = [];
  const avisos = [];
  const E = (donde, msg) => errores.push(`${donde}: ${msg}`);
  const W = (donde, msg) => avisos.push(`${donde}: ${msg}`);

  // Ningún campo puede quedar con el marcador "COMPLETAR" (datos pendientes de pedir).
  const buscarPendientes = (obj, ruta) => {
    if (typeof obj === "string") {
      if (/completar/i.test(obj)) E(ruta, `todavía dice "${obj}": falta completar este dato.`);
    } else if (obj && typeof obj === "object") {
      for (const [k, val] of Object.entries(obj)) {
        if (k === "_nota") continue;
        buscarPendientes(val, Array.isArray(obj) ? `${ruta}[${Number(k) + 1}]` : `${ruta}.${k}`);
      }
    }
  };
  buscarPendientes(datos, "archivo");

  const hoy = datos.fecha_corte ? texto(datos.fecha_corte) : hoyLocal();
  if (!esFecha(hoy)) E("fecha_corte", `"${datos.fecha_corte}" no es una fecha AAAA-MM-DD válida.`);

  // ---------------- Proyectos ----------------
  const proyectos = new Map();
  for (const [i, p] of (datos.proyectos || []).entries()) {
    const ref = texto(p.ref);
    const d = `Proyecto #${i + 1} (${ref || "sin ref"})`;
    if (!ref) { E(d, "falta 'ref' (identificador corto, ej. HUASI3)."); continue; }
    if (proyectos.has(ref)) { E(d, `'ref' duplicada.`); continue; }

    const plazo = entero(p.plazo_inversion, null);
    const obj = entero(p.obj_suscripciones, null);
    const minimas = entero(p.suscripciones_minimas, 0);
    const fInicio = texto(p.fecha_inicio);
    const fCierre = texto(p.fecha_cierre);
    const fProceso = p.fecha_inicio_proceso ? texto(p.fecha_inicio_proceso) : null;
    const enEspera = siNo(p.en_espera, false);
    const c = p.cuota || {};

    if (!texto(p.nombre_proyecto)) E(d, "falta 'nombre_proyecto'.");
    if (!(plazo > 0)) E(d, "'plazo_inversion' (meses del plan) debe ser un entero > 0.");
    if (!(obj > 0)) E(d, "'obj_suscripciones' (cupo) debe ser un entero > 0.");
    if (Number.isNaN(minimas) || minimas < 0) E(d, "'suscripciones_minimas' inválido.");
    if (!esFecha(fInicio)) E(d, "'fecha_inicio' debe ser AAAA-MM-DD.");
    if (!esFecha(fCierre)) E(d, "'fecha_cierre' debe ser AAAA-MM-DD.");
    if (esFecha(fInicio) && esFecha(fCierre) && fCierre < fInicio)
      E(d, "'fecha_cierre' es anterior a 'fecha_inicio'.");
    if (fProceso && !esFecha(fProceso)) E(d, "'fecha_inicio_proceso' debe ser AAAA-MM-DD o null.");
    if (fProceso && esFecha(hoy) && fProceso > hoy)
      E(d, "'fecha_inicio_proceso' está en el futuro (respecto de fecha_corte).");

    const cuota = {
      nombre_cemento_cemento: texto(c.nombre_cemento) || null,
      valor_cemento_unidades: entero(c.valor_cemento_unidades, null),
      valor_cemento: num(c.valor_cemento),
      porcentaje_plan: fraccion(c.porcentaje_plan),
      porcentaje_administrativo: fraccion(c.porcentaje_administrativo),
      porcentaje_iva: fraccion(c.porcentaje_iva),
      // Opcional: % de cuota pura mensual fijo sobre el valor móvil (ej. 0.88 = Fase 2).
      porcentaje_cuota_mensual:
        c.porcentaje_cuota_mensual === undefined || c.porcentaje_cuota_mensual === null || c.porcentaje_cuota_mensual === ""
          ? null
          : fraccion(c.porcentaje_cuota_mensual),
    };
    if (cuota.porcentaje_cuota_mensual !== null && !(cuota.porcentaje_cuota_mensual > 0))
      E(d, "'cuota.porcentaje_cuota_mensual' inválido (usar 0.88 para 0,88 %).");
    if (!(cuota.valor_cemento_unidades > 0)) E(d, "'cuota.valor_cemento_unidades' debe ser un entero > 0.");
    if (!(cuota.valor_cemento > 0)) E(d, "'cuota.valor_cemento' debe ser > 0.");
    for (const k of ["porcentaje_plan", "porcentaje_administrativo", "porcentaje_iva"]) {
      if (cuota[k] === null || Number.isNaN(cuota[k]) || cuota[k] < 0)
        E(d, `'cuota.${k}' inválido (usar 70 para 70%).`);
    }

    let calc = null;
    let mesesRestantes = null;
    if (!errores.some((x) => x.startsWith(d))) {
      calc = cuotaMensualService._calculateValues({ ...cuota, total_cuotas_proyecto: plazo });
      if (!(calc.valor_mensual_final > 0)) E(d, "la cuota mensual calculada es 0.");
      if (fProceso) {
        // El cron del día 1 descuenta un mes por cada día 1 transcurrido desde el inicio.
        const transcurridos = Math.max(0, indiceMes(hoy) - indiceMes(fProceso));
        mesesRestantes =
          p.meses_restantes !== undefined && p.meses_restantes !== null
            ? entero(p.meses_restantes, null)
            : Math.max(0, plazo - transcurridos);
        if (!(mesesRestantes >= 0)) E(d, "'meses_restantes' inválido.");
      }
    }

    proyectos.set(ref, {
      ref,
      nombre_proyecto: texto(p.nombre_proyecto),
      descripcion: texto(p.descripcion) || null,
      forma_juridica: texto(p.forma_juridica) || null,
      ubicacion: texto(p.ubicacion) || null,
      plazo,
      obj,
      minimas,
      fInicio,
      fCierre,
      fProceso,
      enEspera,
      mesesRestantes,
      cuota,
      calc,
      _d: d,
    });
  }
  if (proyectos.size === 0) E("proyectos", "el archivo no tiene proyectos.");

  // ---------------- Clientes ----------------
  const clientes = new Map(); // dni → cliente
  const emails = new Map();
  for (const [i, c] of (datos.clientes || []).entries()) {
    const dni = dniNorm(c.dni);
    const d = `Cliente #${i + 1} (${dni || texto(c.email) || "sin datos"})`;
    if (!dni) { E(d, "falta 'dni'."); continue; }
    if (clientes.has(dni)) { E(d, `DNI ${dni} repetido.`); continue; }
    const email = emailNorm(c.email);
    if (!RE_EMAIL.test(email)) E(d, `email inválido: "${c.email}".`);
    else if (emails.has(email)) E(d, `email ${email} repetido (también lo tiene el DNI ${emails.get(email)}).`);
    else emails.set(email, dni);
    if (!texto(c.nombre)) E(d, "falta 'nombre'.");
    if (!texto(c.apellido)) E(d, "falta 'apellido'.");
    if (!texto(c.telefono)) E(d, "falta 'telefono'.");
    if (dni.length > 20) E(d, "DNI demasiado largo (máx. 20).");
    clientes.set(dni, {
      dni,
      email,
      nombre: texto(c.nombre),
      apellido: texto(c.apellido),
      telefono: texto(c.telefono).slice(0, 20),
      _d: d,
    });
  }

  // ---------------- Suscripciones ----------------
  const suscripciones = [];
  const ordinal = new Map(); // `${proy}:${dni}` → n
  const refs = new Set();
  const porProyecto = new Map();
  for (const [i, s] of (datos.suscripciones || []).entries()) {
    const dni = dniNorm(s.dni);
    const pRef = texto(s.proyecto);
    const d = `Suscripción #${i + 1} (DNI ${dni || "?"} en ${pRef || "?"})`;
    const proyecto = proyectos.get(pRef);
    if (!clientes.has(dni)) E(d, `el DNI ${dni} no está en la lista de clientes.`);
    if (!proyecto) { E(d, `el proyecto '${pRef}' no está en la lista de proyectos.`); continue; }

    const k = `${pRef}:${dni}`;
    ordinal.set(k, (ordinal.get(k) || 0) + 1);
    const ref = texto(s.ref) || `${pRef}:${dni}:${ordinal.get(k)}`;
    if (refs.has(ref)) { E(d, `'ref' ${ref} repetida.`); continue; }
    refs.add(ref);

    // Pagos REALES de la adhesión (fecha y monto de cada recibo), si se conocen.
    // El sistema solo admite planes de 1, 3 o 6 cuotas: con otra cantidad (p. ej. 4)
    // se registra como un único pago por el total, con el detalle de cada recibo.
    let adhRows = null;
    if (s.adhesion_pagos !== undefined && s.adhesion_pagos !== null) {
      if (!Array.isArray(s.adhesion_pagos) || s.adhesion_pagos.length === 0) {
        E(d, "'adhesion_pagos' debe ser una lista de pagos: [{ monto, fecha_pago, ... }].");
      } else {
        const filas = s.adhesion_pagos.map((x, i) => {
          const r = {
            monto: num(x.monto),
            pago: texto(x.fecha_pago),
            venc: x.fecha_vencimiento ? texto(x.fecha_vencimiento) : texto(x.fecha_pago),
            detalle: texto(x.detalle) || null,
          };
          if (!(r.monto > 0)) E(d, `'adhesion_pagos' ${i + 1}: monto inválido.`);
          if (!esFecha(r.pago)) E(d, `'adhesion_pagos' ${i + 1}: 'fecha_pago' debe ser AAAA-MM-DD.`);
          if (!esFecha(r.venc)) E(d, `'adhesion_pagos' ${i + 1}: 'fecha_vencimiento' debe ser AAAA-MM-DD.`);
          return r;
        });
        if ([1, 3, 6].includes(filas.length)) {
          adhRows = filas;
        } else {
          const total = round2(filas.reduce((a, r) => a + (r.monto || 0), 0));
          adhRows = [
            {
              monto: total,
              pago: filas[filas.length - 1].pago,
              venc: filas[0].venc,
              detalle: `Pagada en ${filas.length} cuotas: ` +
                filas.map((r, i) => `${i + 1}) ${r.pago} $${r.monto}${r.detalle ? ` ${r.detalle}` : ""}`).join("; "),
            },
          ];
          W(d, `la adhesión se pagó en ${filas.length} cuotas y el sistema solo admite 1, 3 o 6: se registra como un pago de $${total} con el detalle de cada recibo.`);
        }
      }
    }

    const plan = adhRows
      ? { 1: "contado", 3: "3_cuotas", 6: "6_cuotas" }[adhRows.length]
      : texto(s.plan_adhesion || "contado").toLowerCase();
    const cuotasTot = PLANES_ADHESION[plan];
    if (!cuotasTot) E(d, `'plan_adhesion' inválido: "${s.plan_adhesion}" (contado, 3_cuotas, 6_cuotas o exenta).`);
    const adhPagadas = adhRows ? adhRows.length : plan === "exenta" ? 1 : entero(s.cuotas_adhesion_pagadas, 0);
    if (cuotasTot && !(adhPagadas >= 0 && adhPagadas <= cuotasTot))
      E(d, `'cuotas_adhesion_pagadas' debe estar entre 0 y ${cuotasTot}.`);
    const montoAdhOverride = adhRows
      ? round2(adhRows.reduce((a, r) => a + (r.monto || 0), 0))
      : s.monto_adhesion === undefined
        ? null
        : num(s.monto_adhesion);
    if (Number.isNaN(montoAdhOverride) || (montoAdhOverride !== null && montoAdhOverride < 0))
      E(d, "'monto_adhesion' inválido.");
    const fAdhesion = s.fecha_adhesion ? texto(s.fecha_adhesion) : proyecto.fInicio;
    if (!esFecha(fAdhesion)) E(d, "'fecha_adhesion' debe ser AAAA-MM-DD.");

    const pagadas = entero(s.cuotas_mensuales_pagadas, 0);
    const adeudadas = entero(s.cuotas_mensuales_adeudadas, 0);
    const adelantadas = entero(s.cuotas_mensuales_adelantadas, 0);
    if (!(pagadas >= 0)) E(d, "'cuotas_mensuales_pagadas' debe ser un entero >= 0.");
    if (!(adeudadas >= 0)) E(d, "'cuotas_mensuales_adeudadas' debe ser un entero >= 0.");
    if (!(adelantadas >= 0)) E(d, "'cuotas_mensuales_adelantadas' debe ser un entero >= 0.");
    if (adeudadas > 0 && adelantadas > 0)
      E(d, "no puede tener cuotas adeudadas y adelantadas a la vez.");
    if (proyecto.plazo && pagadas + adeudadas + adelantadas > proyecto.plazo)
      E(d, `pagadas + adeudadas + adelantadas (${pagadas + adeudadas + adelantadas}) supera el plazo del plan (${proyecto.plazo}).`);
    const montoCuotaPagada = s.monto_cuota_pagada === undefined ? null : num(s.monto_cuota_pagada);
    if (Number.isNaN(montoCuotaPagada) || (montoCuotaPagada !== null && montoCuotaPagada <= 0))
      E(d, "'monto_cuota_pagada' inválido.");

    // Detalle REAL de cada cuota pagada (monto, vencimiento, fecha de pago, recibo).
    let detalleCuotas = null;
    if (s.cuotas_pagadas_detalle !== undefined && s.cuotas_pagadas_detalle !== null) {
      if (!Array.isArray(s.cuotas_pagadas_detalle)) {
        E(d, "'cuotas_pagadas_detalle' debe ser una lista: [{ monto, fecha_vencimiento, fecha_pago, detalle }, ...].");
      } else {
        detalleCuotas = s.cuotas_pagadas_detalle.map((x, i) => {
          const r = {
            // Número de cuota real (p. ej. 83 y 84 si se pagaron por adelantado).
            mes: x.mes === undefined || x.mes === null ? i + 1 : entero(x.mes, NaN),
            monto: num(x.monto),
            venc: texto(x.fecha_vencimiento),
            pago: texto(x.fecha_pago || x.fecha_vencimiento),
            detalle: texto(x.detalle) || null,
            sinRegistro: siNo(x.sin_registro, false),
          };
          if (!(r.mes >= 1 && r.mes <= (proyecto.plazo || 9999)))
            E(d, `'cuotas_pagadas_detalle' fila ${i + 1}: número de cuota inválido (${x.mes}).`);
          // $0 solo si se marca explícitamente como cuota sin pago registrado.
          if (Number.isNaN(r.monto) || r.monto === null || r.monto < 0 || (r.monto === 0 && !r.sinRegistro))
            E(d, `'cuotas_pagadas_detalle' cuota ${r.mes}: monto inválido${r.monto === 0 ? " (para $0 marcar \"sin_registro\": true)" : ""}.`);
          if (!esFecha(r.venc)) E(d, `'cuotas_pagadas_detalle' cuota ${i + 1}: 'fecha_vencimiento' debe ser AAAA-MM-DD.`);
          if (!esFecha(r.pago)) E(d, `'cuotas_pagadas_detalle' cuota ${i + 1}: 'fecha_pago' debe ser AAAA-MM-DD.`);
          return r;
        });
        const nums = detalleCuotas.map((r) => r.mes);
        const repetidas = nums.filter((n, i) => nums.indexOf(n) !== i);
        if (repetidas.length)
          E(d, `'cuotas_pagadas_detalle': cuotas repetidas ${[...new Set(repetidas)].join(", ")}.`);
        if (detalleCuotas.length !== pagadas)
          E(d, `'cuotas_pagadas_detalle' tiene ${detalleCuotas.length} cuotas pero 'cuotas_mensuales_pagadas' es ${pagadas}.`);
        if (s.montos_cuotas_pagadas !== undefined || s.monto_cuota_pagada !== undefined)
          E(d, "con 'cuotas_pagadas_detalle' no se usan 'montos_cuotas_pagadas' ni 'monto_cuota_pagada'.");
      }
    }

    // Monto REAL de cada cuota pagada (cuota 1, 2, 3…), si se conoce.
    let montosCuotas = detalleCuotas ? detalleCuotas.map((r) => r.monto) : null;
    if (!detalleCuotas && s.montos_cuotas_pagadas !== undefined && s.montos_cuotas_pagadas !== null) {
      if (!Array.isArray(s.montos_cuotas_pagadas)) {
        E(d, "'montos_cuotas_pagadas' debe ser una lista: [monto cuota 1, monto cuota 2, ...].");
      } else {
        montosCuotas = s.montos_cuotas_pagadas.map(num);
        if (montosCuotas.length !== pagadas)
          E(d, `'montos_cuotas_pagadas' tiene ${montosCuotas.length} montos pero 'cuotas_mensuales_pagadas' es ${pagadas}.`);
        montosCuotas.forEach((m, i) => {
          if (m === null || Number.isNaN(m) || m <= 0)
            E(d, `'montos_cuotas_pagadas': el monto de la cuota ${i + 1} ("${s.montos_cuotas_pagadas[i]}") es inválido.`);
        });
        if (montoCuotaPagada !== null)
          E(d, "usar 'montos_cuotas_pagadas' o 'monto_cuota_pagada', no los dos.");
      }
    }
    const saldo = s.saldo_a_favor === undefined ? 0 : num(s.saldo_a_favor);
    if (Number.isNaN(saldo) || saldo < 0) E(d, "'saldo_a_favor' inválido.");

    const adhCompleta = cuotasTot && adhPagadas === cuotasTot;
    if (pagadas + adeudadas + adelantadas > 0 && !proyecto.fProceso)
      E(d, "tiene cuotas mensuales pero el proyecto no tiene 'fecha_inicio_proceso' (no empezó).");
    if (pagadas + adeudadas > 0 && !adhCompleta)
      W(d, "tiene cuotas mensuales pero la adhesión NO está completa: el sistema no le generará nuevas cuotas mensuales hasta que termine de pagar la adhesión.");

    let fPrimera = null;
    if (proyecto.fProceso) {
      fPrimera = s.fecha_primera_cuota ? texto(s.fecha_primera_cuota) : dia10(proyecto.fProceso, 1);
      if (!esFecha(fPrimera)) E(d, "'fecha_primera_cuota' debe ser AAAA-MM-DD.");
      else if (esFecha(hoy) && adhCompleta && !detalleCuotas) {
        // Cuotas que el sistema ya habría generado a la fecha de corte (una por cada día 1).
        const esperadas = Math.min(
          proyecto.plazo,
          Math.max(0, indiceMes(hoy) - indiceMes(fPrimera) + 1),
        );
        if (pagadas + adeudadas !== esperadas)
          W(
            d,
            `pagadas (${pagadas}) + adeudadas (${adeudadas}) = ${pagadas + adeudadas}, pero a la fecha de corte el sistema habría generado ${esperadas}. ` +
              (pagadas + adeudadas > esperadas
                ? `Si pagó meses por adelantado, poné cuotas_mensuales_pagadas: ${esperadas} y cuotas_mensuales_adelantadas: ${pagadas + adeudadas - esperadas} (así no se le cobran esos meses).`
                : `¿Faltan ${esperadas - pagadas - adeudadas} cuota(s) en cuotas_mensuales_adeudadas?`),
          );
      }
    }

    suscripciones.push({
      ref,
      dni,
      pRef,
      plan,
      cuotasTot,
      adhPagadas,
      montoAdhOverride,
      adhRows,
      detalleCuotas,
      // Números de las cuotas pagadas (1..N, o los reales del detalle).
      mesesPagados: detalleCuotas
        ? detalleCuotas.map((r) => r.mes)
        : Array.from({ length: Math.max(0, pagadas || 0) }, (_, i) => i + 1),
      fAdhesion,
      pagadas,
      adeudadas,
      adelantadas,
      montoCuotaPagada,
      montosCuotas,
      saldo: saldo || 0,
      tokenDisponible: siNo(s.token_disponible, true),
      fPrimera,
      observaciones: texto(s.observaciones) || null,
      _d: d,
    });
    porProyecto.set(pRef, (porProyecto.get(pRef) || 0) + 1);
  }
  if (suscripciones.length === 0) W("suscripciones", "el archivo no tiene suscripciones.");

  for (const [ref, n] of porProyecto) {
    const p = proyectos.get(ref);
    if (p.obj && n > p.obj) E(p._d, `tiene ${n} suscripciones en el archivo pero el cupo es ${p.obj}.`);
  }
  for (const c of clientes.values()) {
    if (!suscripciones.some((s) => s.dni === c.dni))
      W(c._d, "no tiene ninguna suscripción en el archivo (se creará/vinculará solo la cuenta).");
  }

  return { hoy, proyectos, clientes, suscripciones, errores, avisos };
}

// =============================================================================
// 2. ESCRITURA (dentro de una única transacción)
// =============================================================================
async function asegurarTablaControl(t) {
  await sequelize.query(
    `CREATE TABLE IF NOT EXISTS migracion_legado (
       id          SERIAL PRIMARY KEY,
       tipo        VARCHAR(20)  NOT NULL,
       referencia  VARCHAR(150) NOT NULL,
       id_entidad  INTEGER      NOT NULL,
       detalle     JSONB,
       created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
       UNIQUE (tipo, referencia)
     );`,
    { transaction: t },
  );
}
async function buscarControl(tipo, referencia, t) {
  const [rows] = await sequelize.query(
    `SELECT id_entidad FROM migracion_legado WHERE tipo = :tipo AND referencia = :referencia`,
    { replacements: { tipo, referencia }, transaction: t },
  );
  return rows[0] ? rows[0].id_entidad : null;
}
async function registrarControl(tipo, referencia, idEntidad, detalle, t) {
  await sequelize.query(
    `INSERT INTO migracion_legado (tipo, referencia, id_entidad, detalle)
     VALUES (:tipo, :referencia, :id, CAST(:detalle AS JSONB))`,
    {
      replacements: { tipo, referencia, id: idEntidad, detalle: JSON.stringify(detalle || {}) },
      transaction: t,
    },
  );
}

async function generarNombreUsuario(email, usados, t) {
  const base =
    email.split("@")[0].toLowerCase().replace(/[^a-z0-9._]/g, "").slice(0, 40) || "cliente";
  for (let n = 0; n < 1000; n++) {
    const candidato = n === 0 ? base : `${base}${n}`;
    if (usados.has(candidato)) continue;
    const existe = await Usuario.findOne({
      where: { nombre_usuario: candidato, activo: true },
      attributes: ["id"],
      transaction: t,
    });
    if (!existe) {
      usados.add(candidato);
      return candidato;
    }
  }
  throw new Error(`No se pudo generar un nombre de usuario para ${email}`);
}

async function migrar(v, reporte) {
  const t = await sequelize.transaction();
  try {
    // Evita dos ejecuciones simultáneas.
    await sequelize.query(`SELECT pg_advisory_xact_lock(hashtext('migracion_legado'))`, { transaction: t });
    await asegurarTablaControl(t);

    const admin = await Usuario.findOne({
      where: { rol: "admin", activo: true },
      order: [["id", "ASC"]],
      transaction: t,
    });
    if (!admin) throw new Error("No hay ningún administrador activo. Ejecuta primero Scripts/seedAdmin.js.");

    // ---------------- Proyectos ----------------
    const proyectosDb = new Map(); // ref → { proyecto, cuota }
    for (const p of v.proyectos.values()) {
      const existenteId = await buscarControl("proyecto", p.ref, t);
      if (existenteId) {
        const proyecto = await Proyecto.findByPk(existenteId, { transaction: t, lock: t.LOCK.UPDATE });
        if (!proyecto) throw new Error(`El proyecto ${p.ref} figura migrado (ID ${existenteId}) pero ya no existe.`);
        const cuota = await CuotaMensual.findOne({
          where: { id_proyecto: proyecto.id },
          order: [["createdAt", "DESC"]],
          transaction: t,
        });
        // Si quedó sin suscripciones (p. ej. tras --deshacer), se actualizan sus datos
        // de migración con los del archivo: fechas, plazo, cupo, meses restantes y cuota.
        let accion = "ya existía";
        let cuotaVigente = cuota;
        const [[{ n: activas }]] = await sequelize.query(
          `SELECT COUNT(*)::int AS n FROM suscripcion_proyecto WHERE id_proyecto = :id`,
          { replacements: { id: proyecto.id }, transaction: t },
        );
        if (activas === 0) {
          const enProceso = !!p.fProceso && !p.enEspera;
          await proyecto.update(
            {
              plazo_inversion: p.plazo,
              obj_suscripciones: p.obj,
              suscripciones_minimas: p.minimas,
              fecha_inicio: p.fInicio,
              fecha_cierre: p.fCierre,
              fecha_inicio_proceso: p.fProceso || null,
              meses_restantes: p.fProceso ? p.mesesRestantes : null,
              estado_proyecto: enProceso ? "En proceso" : "En Espera",
              objetivo_notificado: enProceso,
              monto_inversion: p.calc.valor_mensual_final.toFixed(2),
            },
            { transaction: t },
          );
          const igual =
            cuota &&
            Number(cuota.valor_cemento_unidades) === p.cuota.valor_cemento_unidades &&
            round2(parseFloat(cuota.valor_cemento)) === round2(p.cuota.valor_cemento) &&
            Number(cuota.total_cuotas_proyecto) === p.plazo &&
            Math.abs(parseFloat(cuota.porcentaje_plan) - p.cuota.porcentaje_plan) < 1e-9 &&
            Math.abs(parseFloat(cuota.porcentaje_administrativo) - p.cuota.porcentaje_administrativo) < 1e-9 &&
            Math.abs(parseFloat(cuota.porcentaje_iva) - p.cuota.porcentaje_iva) < 1e-9 &&
            (cuota.porcentaje_cuota_mensual == null ? null : parseFloat(cuota.porcentaje_cuota_mensual)) ===
              p.cuota.porcentaje_cuota_mensual;
          if (!igual && cuota) {
            // Se actualiza la cuota existente (el sistema maneja una cuota por proyecto).
            await cuota.update(
              {
                nombre_cemento_cemento: p.cuota.nombre_cemento_cemento,
                valor_cemento_unidades: p.cuota.valor_cemento_unidades,
                valor_cemento: p.cuota.valor_cemento,
                total_cuotas_proyecto: p.plazo,
                porcentaje_plan: p.cuota.porcentaje_plan,
                porcentaje_administrativo: p.cuota.porcentaje_administrativo,
                porcentaje_iva: p.cuota.porcentaje_iva,
                porcentaje_cuota_mensual: p.cuota.porcentaje_cuota_mensual,
                ...p.calc,
              },
              { transaction: t },
            );
            cuotaVigente = cuota;
          } else if (!igual) {
            cuotaVigente = await CuotaMensual.create(
              {
                id_proyecto: proyecto.id,
                nombre_proyecto: proyecto.nombre_proyecto,
                nombre_cemento_cemento: p.cuota.nombre_cemento_cemento,
                valor_cemento_unidades: p.cuota.valor_cemento_unidades,
                valor_cemento: p.cuota.valor_cemento,
                total_cuotas_proyecto: p.plazo,
                porcentaje_plan: p.cuota.porcentaje_plan,
                porcentaje_administrativo: p.cuota.porcentaje_administrativo,
                porcentaje_iva: p.cuota.porcentaje_iva,
                porcentaje_cuota_mensual: p.cuota.porcentaje_cuota_mensual,
                ...p.calc,
              },
              { transaction: t },
            );
          }
          accion = `ya existía, sin suscripciones: datos actualizados${igual ? "" : ` (cuota actualizada a $${p.calc.valor_mensual_final})`}`;
        }
        proyectosDb.set(p.ref, { proyecto, cuota: cuotaVigente });
        reporte.proyectos.push({ ref: p.ref, id: proyecto.id, nombre: proyecto.nombre_proyecto, accion });
        continue;
      }

      // en_espera: se carga todo pero el cron NO genera cuotas hasta usar --iniciar.
      const enProceso = !!p.fProceso && !p.enEspera;
      const proyecto = await Proyecto.create(
        {
          nombre_proyecto: p.nombre_proyecto,
          descripcion: p.descripcion,
          forma_juridica: p.forma_juridica,
          ubicacion: p.ubicacion,
          tipo_inversion: "mensual",
          moneda: "ARS", // igual que proyectoService.crearProyecto para 'mensual'
          pack_de_lotes: false,
          plazo_inversion: p.plazo,
          monto_inversion: p.calc.valor_mensual_final.toFixed(2),
          obj_suscripciones: p.obj,
          suscripciones_minimas: p.minimas,
          suscripciones_actuales: 0,
          fecha_inicio: p.fInicio,
          fecha_cierre: p.fCierre,
          estado_proyecto: enProceso ? "En proceso" : "En Espera",
          fecha_inicio_proceso: p.fProceso || null,
          meses_restantes: p.fProceso ? p.mesesRestantes : null,
          objetivo_notificado: enProceso,
          activo: true,
        },
        { transaction: t },
      );
      const cuota = await CuotaMensual.create(
        {
          id_proyecto: proyecto.id,
          nombre_proyecto: p.nombre_proyecto,
          nombre_cemento_cemento: p.cuota.nombre_cemento_cemento,
          valor_cemento_unidades: p.cuota.valor_cemento_unidades,
          valor_cemento: p.cuota.valor_cemento,
          total_cuotas_proyecto: p.plazo,
          porcentaje_plan: p.cuota.porcentaje_plan,
          porcentaje_administrativo: p.cuota.porcentaje_administrativo,
          porcentaje_iva: p.cuota.porcentaje_iva,
          porcentaje_cuota_mensual: p.cuota.porcentaje_cuota_mensual,
          ...p.calc,
        },
        { transaction: t },
      );
      await registrarControl("proyecto", p.ref, proyecto.id, { nombre: p.nombre_proyecto }, t);
      await auditService.registrar({
        usuarioId: admin.id,
        accion: "MIGRACION_LEGADO_PROYECTO",
        entidadTipo: "Proyecto",
        entidadId: proyecto.id,
        datosNuevos: proyecto.toJSON(),
        motivo: `Migración del sistema anterior (ref ${p.ref})`,
        transaccion: t,
      });
      proyectosDb.set(p.ref, { proyecto, cuota });
      reporte.proyectos.push({
        ref: p.ref,
        id: proyecto.id,
        nombre: p.nombre_proyecto,
        accion: "creado",
        estado: proyecto.estado_proyecto,
        cuota_mensual: p.calc.valor_mensual_final,
        meses_restantes: proyecto.meses_restantes,
      });
    }

    // ---------------- Usuarios ----------------
    const usuariosDb = new Map(); // dni → usuario | null (pendiente) | false (conflicto)
    const nombresUsados = new Set();
    for (const c of v.clientes.values()) {
      let usuario = await Usuario.findOne({ where: { dni: c.dni, activo: true }, transaction: t });
      if (usuario && usuario.rol === "admin") {
        reporte.conflictos.push(`${c._d}: el DNI pertenece a un ADMINISTRADOR. No se migra.`);
        usuariosDb.set(c.dni, false);
        continue;
      }
      if (!usuario) {
        const porEmail = await Usuario.findOne({ where: { email: c.email, activo: true }, transaction: t });
        if (porEmail) {
          reporte.conflictos.push(
            `${c._d}: el email ${c.email} ya lo usa otra cuenta (ID ${porEmail.id}, DNI ${porEmail.dni}). Corregir el dato y volver a ejecutar.`,
          );
          usuariosDb.set(c.dni, false);
          continue;
        }
      } else if (usuario.email.toLowerCase() !== c.email) {
        reporte.avisos.push(
          `${c._d}: ya tenía cuenta (ID ${usuario.id}) con otro email (${usuario.email}). Se usa esa cuenta y se conserva su email.`,
        );
      }

      if (usuario) {
        usuariosDb.set(c.dni, usuario);
        if (!(await buscarControl("usuario", c.dni, t))) {
          await registrarControl("usuario", c.dni, usuario.id, { accion: "vinculado" }, t);
          reporte.usuarios.push({ dni: c.dni, email: usuario.email, id: usuario.id, accion: "vinculado (ya tenía cuenta)" });
        }
        continue;
      }

      if (!CREAR_USUARIOS) {
        usuariosDb.set(c.dni, null);
        reporte.pendientes.push(`${c.nombre} ${c.apellido} (DNI ${c.dni}, ${c.email}): todavía no creó su cuenta.`);
        continue;
      }

      // Contraseña aleatoria que nadie conoce: el cliente entra con "Olvidé mi contraseña".
      const contraseñaHash = await authService.hashPassword(crypto.randomBytes(32).toString("hex"));
      usuario = await Usuario.create(
        {
          nombre: c.nombre,
          apellido: c.apellido,
          email: c.email,
          dni: c.dni,
          nombre_usuario: await generarNombreUsuario(c.email, nombresUsados, t),
          contraseña_hash: contraseñaHash,
          numero_telefono: c.telefono,
          rol: "cliente",
          activo: true,
          confirmado_email: true,
          is_2fa_enabled: false,
        },
        { transaction: t },
      );
      await registrarControl("usuario", c.dni, usuario.id, { accion: "creado" }, t);
      usuariosDb.set(c.dni, usuario);
      reporte.usuarios.push({ dni: c.dni, email: c.email, id: usuario.id, nombre_usuario: usuario.nombre_usuario, accion: "creado" });
    }

    // ---------------- Suscripciones ----------------
    for (const s of v.suscripciones) {
      const idYaMigrada = await buscarControl("suscripcion", s.ref, t);
      if (idYaMigrada) {
        if (ACTUALIZAR_MONTOS && s.montosCuotas) {
          // Reemplaza el monto de cada cuota pagada antes del sistema por el real.
          const pagos = await Pago.findAll({
            where: { id_suscripcion: idYaMigrada, estado_pago: "forzado" },
            transaction: t,
          });
          let cambiadas = 0;
          for (const pago of pagos) {
            const pos = s.mesesPagados.indexOf(pago.mes);
            const real = pos >= 0 ? s.montosCuotas[pos] : undefined;
            if (real === undefined || !String(pago.motivo || "").startsWith(MOTIVO_BASE)) continue;
            const cambios = {};
            if (round2(parseFloat(pago.monto)) !== round2(real)) cambios.monto = round2(real).toFixed(2);
            const det = s.detalleCuotas && pos >= 0 ? s.detalleCuotas[pos] : null;
            if (det) {
              if (pago.fecha_vencimiento !== det.venc) cambios.fecha_vencimiento = det.venc;
              if (pago.fecha_pago !== det.pago) cambios.fecha_pago = det.pago;
              const nuevoMotivo = `${MOTIVO_BASE} (ref ${s.ref}) — cuota mensual ${pago.mes}${det.detalle ? ` — ${det.detalle}` : ""}`.slice(0, 500);
              if (pago.motivo !== nuevoMotivo) cambios.motivo = nuevoMotivo;
            }
            if (Object.keys(cambios).length) {
              await pago.update(cambios, { transaction: t });
              cambiadas++;
            }
          }
          const [[tot]] = await sequelize.query(
            `SELECT
               (SELECT COALESCE(SUM(pa.monto),0) FROM pago_adhesion pa JOIN adhesion a ON a.id = pa.id_adhesion
                 WHERE a.id_suscripcion = :id AND pa.estado IN ('pagado','forzado'))
             + (SELECT COALESCE(SUM(p.monto),0) FROM pago p
                 WHERE p.id_suscripcion = :id AND p.estado_pago IN ('pagado','forzado','cubierto_por_puja')) AS total`,
            { replacements: { id: idYaMigrada }, transaction: t },
          );
          await SuscripcionProyecto.update(
            { monto_total_pagado: round2(parseFloat(tot.total)).toFixed(2) },
            { where: { id: idYaMigrada }, transaction: t },
          );
          reporte.suscripciones.push({
            ref: s.ref,
            accion: `montos actualizados (${cambiadas} cuotas)`,
            total_pagado: round2(parseFloat(tot.total)),
          });
        } else {
          reporte.suscripciones.push({ ref: s.ref, accion: "ya existía" });
        }
        continue;
      }
      const usuario = usuariosDb.get(s.dni);
      if (!usuario) {
        reporte.suscripciones.push({
          ref: s.ref,
          accion: usuario === null ? "pendiente (cliente sin cuenta)" : "omitida (conflicto con el cliente)",
        });
        continue;
      }
      const { proyecto, cuota } = proyectosDb.get(s.pRef);
      await proyecto.reload({ transaction: t });
      if (proyecto.suscripciones_actuales >= proyecto.obj_suscripciones) {
        throw new Error(
          `${s._d}: el proyecto ${s.pRef} ya alcanzó su cupo (${proyecto.obj_suscripciones}). Aumenta 'obj_suscripciones'.`,
        );
      }

      // --- Montos ---
      const valorMovil = parseFloat(cuota.valor_movil);
      const exenta = s.plan === "exenta";
      const montoAdhTotal = exenta
        ? 0
        : s.montoAdhOverride !== null
          ? s.montoAdhOverride
          : valorMovil * (PORCENTAJE_ADHESION / 100);
      const montoAdhCuota = montoAdhTotal / s.cuotasTot;
      const adhCompleta = s.adhPagadas === s.cuotasTot;
      const cuotaActual = parseFloat(proyecto.monto_inversion);
      const montoHistorico = s.montoCuotaPagada !== null ? s.montoCuotaPagada : cuotaActual;
      // Meses pagados por adelantado → saldo a favor: el cron del día 1 lo descuenta
      // y esas cuotas quedan "Cubierto" sin cobrarle nada al cliente.
      const saldoAdelantado = round2(round2(montoHistorico) * s.adelantadas);
      const saldoTotal = round2(s.saldo + saldoAdelantado);
      // Monto de la cuota N° mes: el real si se informó, si no el histórico/actual.
      // Monto de la i-ésima cuota pagada: el real si se informó, si no el histórico/actual.
      const montoDePos = (i) => round2(s.montosCuotas ? s.montosCuotas[i] : montoHistorico);
      let sumaCuotas = 0;
      for (let i = 0; i < s.pagadas; i++) sumaCuotas += montoDePos(i);
      const adhAbonada = s.adhRows
        ? s.adhRows.reduce((a, r) => a + round2(r.monto), 0)
        : round2(montoAdhCuota) * (exenta ? 0 : s.adhPagadas);
      const totalPagado = round2(adhAbonada + sumaCuotas + saldoAdelantado);
      const motivo = (extra) =>
        `${MOTIVO_BASE} (ref ${s.ref})${extra ? ` — ${extra}` : ""}${s.observaciones ? ` — ${s.observaciones}` : ""}`.slice(0, 500);

      // --- Suscripción (mismos valores iniciales que adhesionService.crearAdhesion) ---
      const suscripcion = await SuscripcionProyecto.create(
        {
          id_usuario: usuario.id,
          id_proyecto: proyecto.id,
          tokens_disponibles: adhCompleta && s.tokenDisponible ? 1 : 0,
          token_consumido: adhCompleta && !s.tokenDisponible,
          meses_a_pagar: proyecto.plazo_inversion - s.pagadas - s.adeudadas,
          saldo_a_favor: saldoTotal.toFixed(2),
          monto_total_pagado: totalPagado.toFixed(2),
          adhesion_completada: adhCompleta,
          activo: true,
        },
        { transaction: t },
      );
      await proyecto.increment("suscripciones_actuales", { by: 1, transaction: t });
      // Fecha de alta REAL (la de su adhesión en el sistema anterior), no la de la migración:
      // es la que el cliente ve como "Alta" en sus planes.
      await sequelize.query(
        `UPDATE suscripcion_proyecto SET "createdAt" = :fecha WHERE id = :id`,
        { replacements: { fecha: aDate(s.fAdhesion), id: suscripcion.id }, transaction: t },
      );

      // --- Adhesión ---
      const pagosAdhFechas = s.adhRows
        ? s.adhRows.map((r) => r.pago)
        : Array.from({ length: s.adhPagadas }, (_, i) => dia10(s.fAdhesion, i + 1));
      const adhesion = await Adhesion.create(
        {
          id_usuario: usuario.id,
          id_proyecto: proyecto.id,
          id_suscripcion: suscripcion.id,
          valor_movil_referencia: valorMovil,
          porcentaje_adhesion: PORCENTAJE_ADHESION, // exenta: monto 0 (mismo criterio que migrateExistingSubscriptionsToAdhesion.js)
          monto_total_adhesion: montoAdhTotal,
          plan_pago: exenta ? "contado" : s.plan,
          cuotas_totales: s.cuotasTot,
          cuotas_pagadas: s.adhPagadas,
          estado: adhCompleta ? "completada" : s.adhPagadas > 0 ? "en_curso" : "pendiente",
          fecha_completada: adhCompleta ? aDate(pagosAdhFechas[pagosAdhFechas.length - 1]) : null,
        },
        { transaction: t },
      );
      const vencPendienteAdh = proximoVencimiento(v.hoy);
      for (let n = 1; n <= s.cuotasTot; n++) {
        const pagada = n <= s.adhPagadas;
        await PagoAdhesion.create(
          {
            id_adhesion: adhesion.id,
            numero_cuota: n,
            monto: s.adhRows ? s.adhRows[n - 1].monto : montoAdhCuota,
            fecha_vencimiento: s.adhRows
              ? s.adhRows[n - 1].venc
              : pagada ? pagosAdhFechas[n - 1] : dia10(vencPendienteAdh, n - s.adhPagadas - 1),
            fecha_pago: pagada ? pagosAdhFechas[n - 1] : null,
            estado: pagada ? "forzado" : "pendiente",
            motivo: pagada
              ? motivo(
                  exenta
                    ? "adhesión exenta"
                    : `cuota de adhesión ${n}/${s.cuotasTot}${s.adhRows && s.adhRows[n - 1].detalle ? ` — ${s.adhRows[n - 1].detalle}` : ""}`,
                )
              : null,
          },
          { transaction: t },
        );
      }

      // --- Cuotas mensuales ---
      for (let i = 0; i < s.pagadas; i++) {
        const mes = s.mesesPagados[i];
        const real = s.detalleCuotas ? s.detalleCuotas[i] : null;
        const fecha = dia10(s.fPrimera, mes - 1);
        await Pago.create(
          {
            id_suscripcion: suscripcion.id,
            id_usuario: usuario.id,
            id_proyecto: proyecto.id,
            monto: montoDePos(i).toFixed(2),
            fecha_vencimiento: real ? real.venc : fecha,
            fecha_pago: real ? real.pago : fecha,
            estado_pago: "forzado",
            mes,
            motivo: motivo(`cuota mensual ${mes}${real && real.detalle ? ` — ${real.detalle}` : ""}`),
          },
          { transaction: t },
        );
      }
      const vencDeuda = proximoVencimiento(v.hoy);
      // Las adeudadas toman los primeros números de cuota libres (igual que el cron).
      const usados = new Set(s.mesesPagados);
      const numerosDeuda = [];
      for (let n = 1; numerosDeuda.length < s.adeudadas; n++) if (!usados.has(n)) numerosDeuda.push(n);
      for (let j = 1; j <= s.adeudadas; j++) {
        await Pago.create(
          {
            id_suscripcion: suscripcion.id,
            id_usuario: usuario.id,
            id_proyecto: proyecto.id,
            monto: cuotaActual.toFixed(2),
            fecha_vencimiento: vencDeuda,
            estado_pago: "pendiente",
            mes: numerosDeuda[j - 1],
          },
          { transaction: t },
        );
      }

      // --- Resumen de cuenta (igual que _completarAdhesionYActivarSuscripcion) ---
      if (adhCompleta || s.pagadas + s.adeudadas > 0) {
        await resumenCuentaService.createAccountSummary(suscripcion, proyecto, { transaction: t });
        await resumenCuentaService.updateAccountSummaryOnPayment(suscripcion.id, { transaction: t });
      }

      await registrarControl(
        "suscripcion",
        s.ref,
        suscripcion.id,
        { dni: s.dni, proyecto: s.pRef, id_adhesion: adhesion.id },
        t,
      );
      await auditService.registrar({
        usuarioId: admin.id,
        accion: "MIGRACION_LEGADO_SUSCRIPCION",
        entidadTipo: "SuscripcionProyecto",
        entidadId: suscripcion.id,
        datosNuevos: suscripcion.toJSON(),
        motivo: motivo(),
        transaccion: t,
      });

      reporte.suscripciones.push({
        ref: s.ref,
        accion: "creada",
        id_suscripcion: suscripcion.id,
        cliente: usuario.email,
        proyecto: s.pRef,
        adhesion: `${s.adhPagadas}/${s.cuotasTot}${exenta ? " (exenta)" : ""}`,
        cuotas_pagadas: s.pagadas,
        cuotas_adeudadas: s.adeudadas,
        cuotas_adelantadas: s.adelantadas,
        saldo_a_favor: saldoTotal,
        meses_a_pagar: suscripcion.meses_a_pagar,
        token: suscripcion.tokens_disponibles,
        total_pagado: totalPagado,
      });
    }

    // Verificación final de consistencia antes de confirmar.
    for (const { proyecto } of proyectosDb.values()) {
      const [[{ n }]] = await sequelize.query(
        `SELECT COUNT(*)::int AS n FROM suscripcion_proyecto WHERE id_proyecto = :id AND activo = true`,
        { replacements: { id: proyecto.id }, transaction: t },
      );
      await proyecto.reload({ transaction: t });
      if (n !== proyecto.suscripciones_actuales) {
        throw new Error(
          `Inconsistencia en el proyecto ${proyecto.id}: ${n} suscripciones activas vs suscripciones_actuales=${proyecto.suscripciones_actuales}.`,
        );
      }
    }

    if (APLICAR) {
      await t.commit();
    } else {
      await t.rollback();
    }
  } catch (error) {
    await t.rollback();
    throw error;
  }
}

// =============================================================================
// 3. INICIAR PROYECTOS MIGRADOS EN ESPERA (--iniciar=REF)
// =============================================================================
async function iniciarProyectos(refs) {
  console.log(`Proyectos a iniciar: ${refs.join(", ")}\n`);
  const t = await sequelize.transaction();
  try {
    await asegurarTablaControl(t);
    const admin = await Usuario.findOne({
      where: { rol: "admin", activo: true },
      order: [["id", "ASC"]],
      transaction: t,
    });
    for (const ref of refs) {
      const id = await buscarControl("proyecto", ref, t);
      if (!id) throw new Error(`El proyecto '${ref}' no figura como migrado.`);
      const proyecto = await Proyecto.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!proyecto) throw new Error(`El proyecto '${ref}' (ID ${id}) ya no existe.`);
      if (proyecto.estado_proyecto !== "En Espera") {
        console.log(C.warn(`⚠️  ${ref} (ID ${id}) ya está "${proyecto.estado_proyecto}". No se modifica.`));
        continue;
      }
      if (!proyecto.fecha_inicio_proceso || proyecto.meses_restantes === null) {
        throw new Error(
          `'${ref}' no tiene fecha_inicio_proceso/meses_restantes de migración. Para un proyecto nuevo usa el botón "Iniciar" del admin.`,
        );
      }
      const [[stats]] = await sequelize.query(
        `SELECT COUNT(*)::int AS suscripciones,
                COUNT(*) FILTER (WHERE adhesion_completada)::int AS con_adhesion,
                COALESCE(SUM(meses_a_pagar), 0)::int AS meses
           FROM suscripcion_proyecto WHERE id_proyecto = :id AND activo = true`,
        { replacements: { id }, transaction: t },
      );
      const previo = proyecto.toJSON();
      await proyecto.update({ estado_proyecto: "En proceso", objetivo_notificado: true }, { transaction: t });
      await auditService.registrar({
        usuarioId: admin ? admin.id : null,
        accion: "MIGRACION_LEGADO_INICIAR",
        entidadTipo: "Proyecto",
        entidadId: id,
        datosPrevios: previo,
        datosNuevos: proyecto.toJSON(),
        motivo: `Inicio de proyecto migrado (ref ${ref}) sin notificaciones masivas`,
        transaccion: t,
      });
      console.log(
        C.ok(`▶️  ${ref} (ID ${id}) "${proyecto.nombre_proyecto}" → En proceso`) +
          ` | meses restantes: ${proyecto.meses_restantes} | ${stats.suscripciones} suscripciones` +
          ` (${stats.con_adhesion} recibirán cuota el próximo día 1)`,
      );
    }
    if (APLICAR) await t.commit();
    else await t.rollback();
  } catch (error) {
    await t.rollback();
    throw error;
  }
  console.log(`\n${LINEA}`);
  console.log(
    APLICAR
      ? C.ok(C.bold("✅ PROYECTOS INICIADOS. El cron del próximo día 1 genera las cuotas."))
      : C.ok(C.bold("✅ SIMULACIÓN OK. No se guardó nada. Agrega --aplicar para iniciar.")),
  );
  console.log(LINEA);
}

// =============================================================================
// 3b. DESHACER UNA MIGRACIÓN (--deshacer=REF)
// =============================================================================
async function deshacer(refs) {
  console.log(`A deshacer: ${refs.join(", ")}\n`);
  const t = await sequelize.transaction();
  const q = async (sql, replacements) =>
    (await sequelize.query(sql, { replacements, transaction: t }))[0];
  try {
    await sequelize.query(`SELECT pg_advisory_xact_lock(hashtext('migracion_legado'))`, { transaction: t });
    await asegurarTablaControl(t);
    const admin = await Usuario.findOne({ where: { rol: "admin", activo: true }, order: [["id", "ASC"]], transaction: t });

    // Resolver refs: de suscripción o de proyecto (todas sus suscripciones migradas).
    const objetivos = [];
    for (const ref of refs) {
      const idSus = await buscarControl("suscripcion", ref, t);
      if (idSus) { objetivos.push({ ref, id: idSus }); continue; }
      const idProy = await buscarControl("proyecto", ref, t);
      if (!idProy) throw new Error(`'${ref}' no es una suscripción ni un proyecto migrado.`);
      const filas = await q(
        `SELECT m.referencia, m.id_entidad FROM migracion_legado m
           JOIN suscripcion_proyecto s ON s.id = m.id_entidad
          WHERE m.tipo = 'suscripcion' AND s.id_proyecto = :p`,
        { p: idProy },
      );
      if (!filas.length) console.log(C.warn(`⚠️  El proyecto ${ref} no tiene suscripciones migradas.`));
      filas.forEach((f) => objetivos.push({ ref: f.referencia, id: f.id_entidad }));
    }

    for (const { ref, id } of objetivos) {
      const sus = await SuscripcionProyecto.findByPk(id, { transaction: t, lock: t.LOCK.UPDATE });
      if (!sus) {
        await q(`DELETE FROM migracion_legado WHERE tipo='suscripcion' AND referencia=:ref`, { ref });
        console.log(C.warn(`⚠️  ${ref}: la suscripción ya no existía; se limpia el registro.`));
        continue;
      }
      // ¿El cliente ya operó en el sistema? Entonces NO se borra.
      const [[chk]] = await sequelize.query(
        `SELECT
          (SELECT COUNT(*) FROM pago WHERE id_suscripcion=:id AND estado_pago IN ('pagado','cubierto_por_puja'))::int AS pagos_reales,
          (SELECT COUNT(*) FROM transaccion WHERE id_suscripcion=:id
              OR id_pago_mensual IN (SELECT id FROM pago WHERE id_suscripcion=:id))::int AS transacciones,
          (SELECT COUNT(*) FROM pago_adhesion pa JOIN adhesion a ON a.id=pa.id_adhesion
              WHERE a.id_suscripcion=:id AND (pa.estado='pagado' OR pa.id_transaccion IS NOT NULL))::int AS adhesion_real,
          (SELECT COUNT(*) FROM contrato_firmado WHERE id_suscripcion_asociada=:id)::int AS contratos,
          (SELECT COUNT(*) FROM puja WHERE id_suscripcion=:id)::int AS pujas,
          (SELECT COUNT(*) FROM suscripcion_cancelada WHERE id_suscripcion_original=:id)::int AS bajas`,
        { replacements: { id }, transaction: t },
      );
      const motivos = Object.entries(chk).filter(([, n]) => n > 0).map(([k, n]) => `${k}: ${n}`);
      if (motivos.length) {
        throw new Error(
          `${ref} (suscripción ${id}) ya tiene actividad real en el sistema (${motivos.join(", ")}). No se borra nada.`,
        );
      }
      const [[cnt]] = await sequelize.query(
        `SELECT (SELECT COUNT(*) FROM pago WHERE id_suscripcion=:id)::int AS cuotas,
                (SELECT COUNT(*) FROM adhesion WHERE id_suscripcion=:id)::int AS adhesiones`,
        { replacements: { id }, transaction: t },
      );
      const previo = sus.toJSON();
      await q(`DELETE FROM resumenes_cuentas WHERE id_suscripcion=:id`, { id });
      await q(`DELETE FROM pago WHERE id_suscripcion=:id`, { id });
      await q(`DELETE FROM pago_adhesion WHERE id_adhesion IN (SELECT id FROM adhesion WHERE id_suscripcion=:id)`, { id });
      await q(`DELETE FROM adhesion WHERE id_suscripcion=:id`, { id });
      await q(`DELETE FROM suscripcion_proyecto WHERE id=:id`, { id });
      await q(
        `UPDATE proyecto SET suscripciones_actuales = GREATEST(0, suscripciones_actuales - 1) WHERE id=:p`,
        { p: sus.id_proyecto },
      );
      await q(`DELETE FROM migracion_legado WHERE tipo='suscripcion' AND referencia=:ref`, { ref });
      await auditService.registrar({
        usuarioId: admin ? admin.id : null,
        accion: "MIGRACION_LEGADO_DESHACER",
        entidadTipo: "SuscripcionProyecto",
        entidadId: id,
        datosPrevios: previo,
        motivo: `Se deshace la migración de ${ref} para volver a cargarla`,
        transaccion: t,
      });
      console.log(
        C.ok(`🗑️  ${ref} (suscripción ${id}): borrada con su adhesión, ${cnt.cuotas} cuotas y su resumen.`) +
          " El usuario y el proyecto se conservan.",
      );
    }
    if (APLICAR) await t.commit();
    else await t.rollback();
  } catch (error) {
    await t.rollback();
    throw error;
  }
  console.log(`\n${LINEA}`);
  console.log(
    APLICAR
      ? C.ok(C.bold("✅ DESHECHO. Ya puedes volver a cargar con el archivo corregido."))
      : C.ok(C.bold("✅ SIMULACIÓN OK. No se borró nada. Agrega --aplicar para deshacer.")),
  );
  console.log(LINEA);
}

// =============================================================================
// 4. PROGRAMA PRINCIPAL
// =============================================================================
function imprimirReporte(v, reporte) {
  const contar = (accion) => reporte.suscripciones.filter((s) => s.accion === accion).length;
  console.log(`\n${LINEA}\n${C.bold("RESULTADO")}\n${LINEA}`);
  for (const p of reporte.proyectos) {
    console.log(
      `🏗️  ${p.ref} → ID ${p.id} "${p.nombre}" — ${p.accion}` +
        (p.accion === "creado"
          ? ` | ${p.estado}${p.estado === "En Espera" && p.meses_restantes !== null ? " (iniciar con --iniciar=" + p.ref + ")" : ""} | cuota $${p.cuota_mensual} | meses restantes: ${p.meses_restantes ?? "-"}`
          : ""),
    );
  }
  const creados = reporte.usuarios.filter((u) => u.accion === "creado").length;
  console.log(`👤 Usuarios: ${creados} creados, ${reporte.usuarios.length - creados} vinculados a cuentas existentes`);
  reporte.suscripciones
    .filter((s) => s.accion.startsWith("montos actualizados"))
    .forEach((s) => console.log(`💲 ${s.ref}: ${s.accion} — total pagado ahora $${s.total_pagado}`));
  console.log(
    `📄 Suscripciones: ${contar("creada")} creadas, ${contar("ya existía")} ya migradas antes, ` +
      `${contar("pendiente (cliente sin cuenta)")} pendientes, ${contar("omitida (conflicto con el cliente)")} omitidas`,
  );
  const creadas = reporte.suscripciones.filter((s) => s.accion === "creada");
  if (creadas.length) {
    console.log(C.dim("\n   ref | cliente | adhesión | pagadas | adeudadas | adelantadas | saldo a favor | meses a pagar | token | total pagado"));
    for (const s of creadas) {
      console.log(
        C.dim(
          `   ${s.ref} | ${s.cliente} | ${s.adhesion} | ${s.cuotas_pagadas} | ${s.cuotas_adeudadas} | ${s.cuotas_adelantadas} | $${s.saldo_a_favor} | ${s.meses_a_pagar} | ${s.token} | $${s.total_pagado}`,
        ),
      );
    }
  }
  if (reporte.pendientes.length) {
    console.log(C.warn(`\n⏳ Clientes que aún no tienen cuenta (${reporte.pendientes.length}):`));
    reporte.pendientes.forEach((x) => console.log(C.warn(`   • ${x}`)));
  }
  if (reporte.avisos.length) {
    console.log(C.warn(`\n⚠️  Avisos (${reporte.avisos.length}):`));
    reporte.avisos.forEach((x) => console.log(C.warn(`   • ${x}`)));
  }
  if (reporte.conflictos.length) {
    console.log(C.err(`\n❌ Conflictos — estos clientes NO se migraron (${reporte.conflictos.length}):`));
    reporte.conflictos.forEach((x) => console.log(C.err(`   • ${x}`)));
  }
}

async function main() {
  console.log(`${LINEA}\n${C.bold("MIGRACIÓN DE CLIENTES DEL SISTEMA ANTERIOR")}\n${LINEA}`);
  console.log(
    `Modo:     ${APLICAR ? C.err(C.bold("APLICAR (escribe en la base de datos)")) : C.ok(C.bold("SIMULACIÓN (no guarda nada)"))}`,
  );
  console.log(`Usuarios: ${CREAR_USUARIOS ? "crear los que no existan" : "solo vincular cuentas existentes (--no-crear-usuarios)"}`);
  // Mostrar la base REAL a la que se conecta (DATABASE_URL tiene prioridad sobre DB_*).
  let destino = `${process.env.DB_NAME}@${process.env.DB_HOST}:${process.env.DB_PORT} (variables DB_*)`;
  if (process.env.DATABASE_URL) {
    try {
      const u = new URL(process.env.DATABASE_URL);
      destino = `${u.pathname.slice(1)}@${u.hostname}:${u.port || 5432} (DATABASE_URL)`;
    } catch (_) {
      destino = "(DATABASE_URL con formato no reconocido)";
    }
  }
  console.log(`Base:     ${C.bold(destino)}`);

  if (DESHACER) {
    await sequelize.authenticate();
    configureAssociations();
    await deshacer(DESHACER);
    return;
  }

  if (INICIAR) {
    await sequelize.authenticate();
    configureAssociations();
    await iniciarProyectos(INICIAR);
    return;
  }

  const { ruta, datos } = leerArchivo();
  console.log(`Archivo:  ${ruta}`);
  const v = validarYNormalizar(datos);
  console.log(`Corte:    ${v.hoy} | ${v.proyectos.size} proyectos, ${v.clientes.size} clientes, ${v.suscripciones.length} suscripciones`);

  if (v.errores.length) {
    console.log(C.err(`\n❌ El archivo tiene ${v.errores.length} error(es). No se tocó la base de datos:`));
    v.errores.forEach((e) => console.log(C.err(`   • ${e}`)));
    if (v.avisos.length) {
      console.log(C.warn(`\n⚠️  Avisos (${v.avisos.length}):`));
      v.avisos.forEach((x) => console.log(C.warn(`   • ${x}`)));
    }
    process.exitCode = 1;
    return;
  }
  console.log(C.ok("✅ Archivo válido."));

  await sequelize.authenticate();
  configureAssociations();

  const reporte = { proyectos: [], usuarios: [], suscripciones: [], pendientes: [], avisos: [...v.avisos], conflictos: [] };
  await migrar(v, reporte);
  imprimirReporte(v, reporte);

  const sello = new Date().toISOString().replace(/[:.]/g, "-");
  const rutaReporte = path.join(path.dirname(ruta), `reporte-${APLICAR ? "aplicado" : "simulacion"}-${sello}.json`);
  fs.writeFileSync(rutaReporte, JSON.stringify({ modo: APLICAR ? "aplicar" : "simulacion", fecha_corte: v.hoy, ...reporte }, null, 2));

  console.log(`\n${LINEA}`);
  if (APLICAR) {
    console.log(C.ok(C.bold("✅ MIGRACIÓN APLICADA. Los cambios se guardaron.")));
  } else {
    console.log(C.ok(C.bold("✅ SIMULACIÓN OK. No se guardó nada.")));
    console.log("   Si el resultado es el esperado, vuelve a ejecutar agregando --aplicar");
  }
  console.log(`   Reporte: ${rutaReporte}\n${LINEA}`);
}

main()
  .catch((error) => {
    console.error(C.err(`\n❌ ERROR: ${error.message}`));
    console.error(C.err("   No se guardó ningún cambio (la transacción se revirtió)."));
    if (process.env.DEBUG_MIGRACION) console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await sequelize.close();
    } catch (_) {
      /* noop */
    }
  });
