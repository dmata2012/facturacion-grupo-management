const router = require('express').Router();
const { query } = require('../config/db');
const { verificarToken } = require('../middleware/auth');
const { permiso, NIVEL } = require('../middleware/permiso');

const verHerramientas   = permiso('herramientas', NIVEL.VER);
const editarHerramientas = permiso('herramientas', NIVEL.EDITAR);

router.use(verificarToken);

// ══ HERRAMIENTAS DE CÁLCULO ══════════════════════════════════
//
// Calculadoras de apoyo: nómina (bruto↔neto), asimilados a salarios,
// finiquito y liquidación, y utilidades sueltas (CLABE, RFC, días hábiles).
//
// La decisión que manda sobre todo lo demás: las tarifas NO viven en el código.
// El ISR, el subsidio, la UMA y el salario mínimo cambian cada año; si
// estuvieran aquí dentro, cada enero habría que volver a desplegar el sistema
// para que la nómina dejara de calcularse mal, y nadie se enteraría de que está
// usando una tabla vieja porque la pantalla se vería igual.
//
// Viven en fac_herr_tablas, se editan desde la pantalla, y cada una carga su
// vigencia y si alguien ya la verificó. Mientras no se verifique, cada
// resultado sale marcado: vale más una cifra con advertencia que una cifra
// segura y equivocada.

// ── Tablas de arranque ──
// Son un PUNTO DE PARTIDA, no una fuente de verdad: nacen sin verificar a
// propósito. Quien las use tiene que cotejarlas contra el DOF (tarifa del
// art. 96 LISR, Anexo 8 de la RMF) y marcarlas verificadas desde la pantalla.
const TABLAS_SEED = {
  isr_mensual: {
    vigencia: 'por confirmar',
    nota: 'Tarifa mensual del art. 96 LISR (Anexo 8 RMF). Cotejar contra el DOF.',
    filas: [
      { li: 0.01,       ls: 746.04,     cuota: 0.00,      pct: 1.92 },
      { li: 746.05,     ls: 6332.05,    cuota: 14.32,     pct: 6.40 },
      { li: 6332.06,    ls: 11128.01,   cuota: 371.83,    pct: 10.88 },
      { li: 11128.02,   ls: 12935.82,   cuota: 893.63,    pct: 16.00 },
      { li: 12935.83,   ls: 15487.71,   cuota: 1182.88,   pct: 17.92 },
      { li: 15487.72,   ls: 31236.49,   cuota: 1640.18,   pct: 21.36 },
      { li: 31236.50,   ls: 49233.00,   cuota: 5004.12,   pct: 23.52 },
      { li: 49233.01,   ls: 93993.90,   cuota: 9236.89,   pct: 30.00 },
      { li: 93993.91,   ls: 125325.20,  cuota: 22665.17,  pct: 32.00 },
      { li: 125325.21,  ls: 375975.61,  cuota: 32691.18,  pct: 34.00 },
      { li: 375975.62,  ls: null,       cuota: 117912.32, pct: 35.00 }
    ]
  },
  subsidio_mensual: {
    vigencia: 'por confirmar',
    nota: 'Subsidio para el empleo mensual. Desde 2025 es un monto único para ingresos hasta cierto tope; antes era una tabla por rangos. Las dos formas caben aquí: una fila o varias.',
    filas: [
      { li: 0.01, ls: 10171.00, subsidio: 474.65 }
    ]
  },
  imss_obrero: {
    vigencia: 'por confirmar',
    nota: 'Cuotas del TRABAJADOR sobre el salario base de cotización (SBC). Las del patrón no entran: esta calculadora es para saber qué se le retiene a la persona.',
    uma_diaria: 113.14,
    conceptos: [
      { clave: 'eym_excedente', nombre: 'Enfermedad y maternidad · excedente',
        pct: 0.40, sobre: 'excedente_3uma' },
      { clave: 'eym_dinero',    nombre: 'Enfermedad y maternidad · prestaciones en dinero',
        pct: 0.25, sobre: 'sbc' },
      { clave: 'eym_gmp',       nombre: 'Gastos médicos pensionados',
        pct: 0.375, sobre: 'sbc' },
      { clave: 'iv',            nombre: 'Invalidez y vida',
        pct: 0.625, sobre: 'sbc' },
      { clave: 'cv',            nombre: 'Cesantía y vejez',
        pct: 1.125, sobre: 'sbc' }
    ]
  },
  laboral: {
    vigencia: 'por confirmar',
    nota: 'Mínimos de la LFT. El aguinaldo y la prima vacacional pueden ser mayores por contrato: lo que esté aquí es lo que se usa.',
    salario_minimo: 278.80,
    salario_minimo_frontera: 419.88,
    dias_aguinaldo: 15,
    prima_vacacional_pct: 25,
    prima_antiguedad_dias_por_anio: 12,
    prima_antiguedad_tope_sm: 2,
    indemnizacion_meses: 3,
    dias_por_anio_despido: 20
  }
};

// Días de vacaciones por año cumplido (LFT post-reforma 2023). Se usa para el
// factor de integración y para las vacaciones pendientes del finiquito.
function diasVacacionesPorAnio(anio) {
  if (anio <= 0)  return 0;
  if (anio === 1) return 12;
  if (anio === 2) return 14;
  if (anio === 3) return 16;
  if (anio === 4) return 18;
  if (anio === 5) return 20;
  if (anio <= 10) return 22;
  if (anio <= 15) return 24;
  if (anio <= 20) return 26;
  if (anio <= 25) return 28;
  if (anio <= 30) return 30;
  return 32;
}

(async () => {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS fac_herr_tablas (
        clave TEXT PRIMARY KEY,
        valor JSONB NOT NULL,
        verificada BOOLEAN DEFAULT FALSE,
        verificada_por_nombre TEXT,
        verificada_en TIMESTAMP,
        actualizado_por_nombre TEXT,
        actualizado_en TIMESTAMP DEFAULT NOW()
      )`);
    // Solo siembra lo que falta: una tabla que alguien ya corrigió no se pisa.
    for (const [clave, valor] of Object.entries(TABLAS_SEED)) {
      await query(`INSERT INTO fac_herr_tablas(clave, valor) VALUES($1, $2)
                   ON CONFLICT (clave) DO NOTHING`, [clave, JSON.stringify(valor)]);
    }
  } catch (e) { console.warn('Migración de tablas de cálculo:', e.message); }
})();

async function leerTablas() {
  const t = {};
  for (const clave of Object.keys(TABLAS_SEED)) t[clave] = { ...TABLAS_SEED[clave], _seed: true };
  try {
    const r = await query(`SELECT clave, valor, verificada,
                                  verificada_por_nombre,
                                  TO_CHAR(verificada_en,'YYYY-MM-DD') AS verificada_en,
                                  actualizado_por_nombre,
                                  TO_CHAR(actualizado_en,'YYYY-MM-DD') AS actualizado_en
                             FROM fac_herr_tablas`);
    r.rows.forEach(x => {
      t[x.clave] = { ...(x.valor || {}), verificada: !!x.verificada,
                     verificada_por: x.verificada_por_nombre, verificada_en: x.verificada_en,
                     actualizado_por: x.actualizado_por_nombre, actualizado_en: x.actualizado_en };
    });
  } catch (e) { /* sin tabla todavía: se usan las de arranque */ }
  return t;
}

// Qué tan confiable es el resultado. Viaja con CADA cálculo, no solo en la
// pantalla de configuración: quien imprima un finiquito tiene que ver de qué
// tablas salió.
function sello(tablas, usadas) {
  const faltan = usadas.filter(k => !tablas[k]?.verificada);
  return {
    verificado: faltan.length === 0,
    sin_verificar: faltan,
    vigencias: Object.fromEntries(usadas.map(k => [k, tablas[k]?.vigencia || 'sin indicar'])),
    aviso: faltan.length
      ? 'Este cálculo usa tablas que nadie ha verificado. Cotéjalas contra el DOF antes de pagar con ellas.'
      : null
  };
}

const redondea = n => Math.round((Number(n) || 0) * 100) / 100;

// ── ISR por tarifa ──
// La tarifa de la ley es MENSUAL. Las de quincena y semana salen de prorratear
// sus límites y su cuota fija por los días del periodo, que es como se arman
// las tablas publicadas. Los porcentajes no se tocan.
const DIAS_MES = 30.4;
const DIAS_PERIODO = { mensual: DIAS_MES, quincenal: 15, semanal: 7, diario: 1, anual: 365 };

function tarifaProrrateada(filas, dias) {
  const f = dias / DIAS_MES;
  return (filas || []).map(x => ({
    li: redondea(x.li * f),
    ls: x.ls == null ? null : redondea(x.ls * f),
    cuota: redondea(x.cuota * f),
    pct: Number(x.pct) || 0
  }));
}

function isrDeTarifa(base, filas) {
  const b = Number(base) || 0;
  if (b <= 0) return { isr: 0, renglon: null };
  const fila = filas.find(x => b >= x.li && (x.ls == null || b <= x.ls))
            || filas[filas.length - 1];
  const excedente = redondea(b - fila.li);
  const marginal  = redondea(excedente * fila.pct / 100);
  return {
    isr: redondea(fila.cuota + marginal),
    renglon: { li: fila.li, ls: fila.ls, cuota: fila.cuota, pct: fila.pct,
               excedente, marginal }
  };
}

function subsidioDe(base, filas, dias) {
  const f = dias / DIAS_MES;
  const b = Number(base) || 0;
  const fila = (filas || []).find(x => b >= redondea(x.li * f)
                                    && (x.ls == null || b <= redondea(x.ls * f)));
  return fila ? redondea(fila.subsidio * f) : 0;
}

// ── IMSS: cuota obrera ──
function imssObrero(sbcDiario, dias, cfg) {
  const sbc = Number(sbcDiario) || 0;
  const uma = Number(cfg?.uma_diaria) || 0;
  const tres = uma * 3;
  const partes = (cfg?.conceptos || []).map(c => {
    const base = c.sobre === 'excedente_3uma' ? Math.max(0, sbc - tres) : sbc;
    return { clave: c.clave, nombre: c.nombre, pct: c.pct,
             base_diaria: redondea(base),
             importe: redondea(base * (Number(c.pct) || 0) / 100 * dias) };
  });
  return { partes, total: redondea(partes.reduce((a, x) => a + x.importe, 0)) };
}

// ── Nómina: de bruto a neto ──
function brutoANeto(bruto, opciones, tablas) {
  const periodo = DIAS_PERIODO[opciones.periodo] ? opciones.periodo : 'mensual';
  const dias = DIAS_PERIODO[periodo];
  const g = Math.max(0, Number(bruto) || 0);

  const tarifa = tarifaProrrateada(tablas.isr_mensual?.filas, dias);
  const t = isrDeTarifa(g, tarifa);

  // El subsidio solo aplica a sueldos y salarios, nunca a asimilados.
  const subs = opciones.con_subsidio === false ? 0
             : subsidioDe(g, tablas.subsidio_mensual?.filas, dias);
  // Cuando el subsidio supera al impuesto, la diferencia se le entrega al
  // trabajador; no se le resta nada por ISR.
  const isrRetenido = redondea(Math.max(0, t.isr - subs));
  const subsidioEntregado = redondea(Math.max(0, subs - t.isr));

  const sbc = opciones.con_imss === false ? 0
            : (Number(opciones.sbc_diario) > 0 ? Number(opciones.sbc_diario) : g / dias);
  const imss = opciones.con_imss === false
             ? { partes: [], total: 0 }
             : imssObrero(sbc, dias, tablas.imss_obrero);

  const otras = Math.max(0, Number(opciones.otras_deducciones) || 0);
  const deducciones = redondea(isrRetenido + imss.total + otras);
  const neto = redondea(g + subsidioEntregado - deducciones);

  return {
    periodo, dias,
    bruto: redondea(g),
    isr_tarifa: t.isr,
    renglon: t.renglon,
    subsidio: redondea(subs),
    isr_retenido: isrRetenido,
    subsidio_entregado: subsidioEntregado,
    imss: imss.partes,
    imss_total: imss.total,
    sbc_diario: redondea(sbc),
    otras_deducciones: redondea(otras),
    total_deducciones: deducciones,
    neto
  };
}

// ── Nómina: de neto a bruto ──
// Se resuelve por tanteo (bisección). No hay fórmula cerrada: el ISR es una
// tarifa por tramos, así que el bruto que produce un neto dado solo se
// encuentra buscándolo. La función es creciente, así que la bisección siempre
// converge; 60 pasos dejan el error muy por debajo del centavo.
function netoABruto(netoObjetivo, opciones, tablas) {
  const objetivo = Math.max(0, Number(netoObjetivo) || 0);
  if (!objetivo) return { ...brutoANeto(0, opciones, tablas), buscado: objetivo, pasos: 0 };

  let lo = 0, hi = Math.max(objetivo * 3, 1000), pasos = 0;
  // Se amplía el techo hasta que de verdad pase del objetivo
  while (brutoANeto(hi, opciones, tablas).neto < objetivo && hi < 1e9) { hi *= 2; pasos++; }
  for (let i = 0; i < 60; i++) {
    const medio = (lo + hi) / 2;
    if (brutoANeto(medio, opciones, tablas).neto < objetivo) lo = medio; else hi = medio;
    pasos++;
  }
  const bruto = redondea(hi);
  return { ...brutoANeto(bruto, opciones, tablas), buscado: redondea(objetivo), pasos };
}

// ── Fechas ──
const aFecha = s => {
  const m = String(s || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(m) ? new Date(m + 'T12:00:00') : null;
};
const aISO = d => d.toISOString().slice(0, 10);
const diasEntre = (a, b) => Math.round((b - a) / 86400000);

// Días festivos obligatorios del art. 74 LFT para un año.
function festivosLFT(anio) {
  const lunesDe = (mes, cual) => {   // mes 0-11, cual = 1er/2o/3er lunes
    const d = new Date(Date.UTC(anio, mes, 1));
    while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1);
    d.setUTCDate(d.getUTCDate() + 7 * (cual - 1));
    return d.toISOString().slice(0, 10);
  };
  const f = [
    { fecha: `${anio}-01-01`, nombre: 'Año nuevo' },
    { fecha: lunesDe(1, 1),   nombre: 'Día de la Constitución (1er lunes de febrero)' },
    { fecha: lunesDe(2, 3),   nombre: 'Natalicio de Benito Juárez (3er lunes de marzo)' },
    { fecha: `${anio}-05-01`, nombre: 'Día del Trabajo' },
    { fecha: `${anio}-09-16`, nombre: 'Independencia' },
    { fecha: lunesDe(10, 3),  nombre: 'Revolución Mexicana (3er lunes de noviembre)' },
    { fecha: `${anio}-12-25`, nombre: 'Navidad' }
  ];
  // Transmisión del Poder Ejecutivo: cada seis años, el 1 de octubre.
  if ((anio - 2024) % 6 === 0 && anio >= 2024)
    f.push({ fecha: `${anio}-10-01`, nombre: 'Transmisión del Poder Ejecutivo' });
  return f.sort((a, b) => a.fecha.localeCompare(b.fecha));
}

// ── RUTAS ───────────────────────────────────────────────────

router.get('/tablas', verHerramientas, async (req, res) => {
  try {
    const t = await leerTablas();
    res.json({ tablas: t, por_defecto: TABLAS_SEED,
               sin_verificar: Object.keys(t).filter(k => !t[k].verificada) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.put('/tablas/:clave', editarHerramientas, async (req, res) => {
  try {
    const clave = req.params.clave;
    if (!Object.prototype.hasOwnProperty.call(TABLAS_SEED, clave))
      return res.status(400).json({ error: 'Esa tabla no existe.' });
    const valor = req.body?.valor;
    if (!valor || typeof valor !== 'object')
      return res.status(400).json({ error: 'Falta el contenido de la tabla.' });

    // Cambiar una tabla la deja SIN VERIFICAR otra vez. Si al editarla
    // conservara el visto bueno anterior, bastaría con teclear mal un número
    // para que una cifra equivocada saliera avalada.
    await query(`
      INSERT INTO fac_herr_tablas(clave, valor, verificada, actualizado_por_nombre, actualizado_en)
      VALUES($1,$2,FALSE,$3,NOW())
      ON CONFLICT (clave) DO UPDATE
        SET valor = $2, verificada = FALSE,
            verificada_por_nombre = NULL, verificada_en = NULL,
            actualizado_por_nombre = $3, actualizado_en = NOW()`,
      [clave, JSON.stringify(valor), req.usuario?.nombre || null]);
    res.json({ ok: true, clave, verificada: false });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/tablas/:clave/verificar', editarHerramientas, async (req, res) => {
  try {
    const r = await query(`
      UPDATE fac_herr_tablas
         SET verificada = TRUE, verificada_por_nombre = $2, verificada_en = NOW()
       WHERE clave = $1 RETURNING clave`, [req.params.clave, req.usuario?.nombre || null]);
    if (!r.rows.length) return res.status(404).json({ error: 'Esa tabla no existe.' });
    res.json({ ok: true, clave: r.rows[0].clave });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/nomina', verHerramientas, async (req, res) => {
  try {
    const t = await leerTablas();
    const monto = Number(req.body.monto);
    if (!(monto > 0)) return res.status(400).json({ error: 'Indica un monto mayor a 0.' });
    const op = {
      periodo: req.body.periodo,
      sbc_diario: req.body.sbc_diario,
      otras_deducciones: req.body.otras_deducciones,
      con_imss: req.body.con_imss !== false,
      con_subsidio: req.body.con_subsidio !== false
    };
    const r = req.body.modo === 'neto' ? netoABruto(monto, op, t) : brutoANeto(monto, op, t);
    res.json({ ...r, modo: req.body.modo === 'neto' ? 'neto' : 'bruto',
               sello: sello(t, ['isr_mensual', 'subsidio_mensual', 'imss_obrero']) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Asimilados a salarios (art. 94 LISR): misma tarifa, SIN subsidio al empleo y
// SIN cuotas del IMSS. Es la diferencia que hace que un asimilado y un
// asalariado con el mismo bruto no reciban lo mismo.
router.post('/asimilados', verHerramientas, async (req, res) => {
  try {
    const t = await leerTablas();
    const monto = Number(req.body.monto);
    if (!(monto > 0)) return res.status(400).json({ error: 'Indica un monto mayor a 0.' });
    const op = { periodo: req.body.periodo, con_imss: false, con_subsidio: false,
                 otras_deducciones: req.body.otras_deducciones };
    const r = req.body.modo === 'neto' ? netoABruto(monto, op, t) : brutoANeto(monto, op, t);
    res.json({ ...r, modo: req.body.modo === 'neto' ? 'neto' : 'bruto',
               sello: sello(t, ['isr_mensual']) });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Finiquito y liquidación ──
router.post('/finiquito', verHerramientas, async (req, res) => {
  try {
    const t = await leerTablas();
    const cfg = t.laboral || TABLAS_SEED.laboral;

    let { salario_diario, fecha_ingreso, fecha_baja, dias_vacaciones_pendientes } = req.body;
    // El finiquito casi siempre se calcula para quien YA no esta en la
    // plantilla, o para alguien con quien se esta negociando: por eso los datos
    // se capturan y el colaborador es opcional, no al reves.
    let nombre = req.body.nombre || null, puesto = req.body.puesto || null;

    // Si viene un colaborador, sus datos mandan sobre lo capturado a mano: el
    // expediente es la fuente, y recapturar es la forma más fácil de pagar mal.
    if (req.body.empleado_id) {
      const e = await query(
        `SELECT nombre, puesto, salario_base,
                TO_CHAR(fecha_ingreso,'YYYY-MM-DD') AS fecha_ingreso
           FROM fac_empleados WHERE id=$1`, [req.body.empleado_id]);
      if (!e.rows.length) return res.status(404).json({ error: 'Colaborador no encontrado.' });
      const emp = e.rows[0];
      nombre = emp.nombre; puesto = emp.puesto;
      fecha_ingreso = fecha_ingreso || emp.fecha_ingreso;
      if (!(Number(salario_diario) > 0)) salario_diario = Number(emp.salario_base || 0) / 30;
      if (dias_vacaciones_pendientes == null) {
        try {
          const v = await query(
            `SELECT COALESCE(SUM(dias_correspondientes - dias_tomados),0) AS n
               FROM fac_vacaciones_periodos WHERE empleado_id=$1`, [req.body.empleado_id]);
          dias_vacaciones_pendientes = Number(v.rows[0].n) || 0;
        } catch (err) { dias_vacaciones_pendientes = 0; }
      }
    }

    const ing = aFecha(fecha_ingreso), baja = aFecha(fecha_baja);
    if (!ing || !baja) return res.status(400).json({ error: 'Indica fecha de ingreso y fecha de baja.' });
    if (baja < ing)    return res.status(400).json({ error: 'La baja no puede ser anterior al ingreso.' });
    const sd = Number(salario_diario);
    if (!(sd > 0)) return res.status(400).json({ error: 'Indica el salario diario.' });

    const diasTotales = diasEntre(ing, baja) + 1;
    const anios = Math.floor(diasTotales / 365);
    const diasVac = diasVacacionesPorAnio(Math.max(1, anios));

    // Salario diario integrado: el que manda para la indemnización.
    const factor = 1 + ((cfg.dias_aguinaldo + diasVac * (cfg.prima_vacacional_pct / 100)) / 365);
    const sdi = redondea(sd * factor);

    // Aguinaldo proporcional: días trabajados DEL AÑO de la baja.
    const inicioAnio = new Date(Date.UTC(baja.getFullYear(), 0, 1, 12));
    const desdeAnio = ing > inicioAnio ? ing : inicioAnio;
    const diasDelAnio = diasEntre(desdeAnio, baja) + 1;
    const aguinaldo = redondea(cfg.dias_aguinaldo * (diasDelAnio / 365) * sd);

    const vacDias = Math.max(0, Number(dias_vacaciones_pendientes) || 0);
    const vacaciones = redondea(vacDias * sd);
    const prima = redondea(vacaciones * (cfg.prima_vacacional_pct / 100));

    const partes = [
      { concepto: `Aguinaldo proporcional (${cfg.dias_aguinaldo} días × ${diasDelAnio}/365)`,
        dias: redondea(cfg.dias_aguinaldo * diasDelAnio / 365), importe: aguinaldo },
      { concepto: 'Vacaciones pendientes', dias: vacDias, importe: vacaciones },
      { concepto: `Prima vacacional ${cfg.prima_vacacional_pct}%`, dias: null, importe: prima }
    ];

    const esLiquidacion = req.body.tipo === 'liquidacion';
    // Los 20 días por año NO van en toda liquidación: proceden cuando el
    // trabajador opta por la indemnización del art. 50 de la LFT —negativa a
    // reinstalar, o rescisión imputable al patrón—. Incluirlos siempre
    // inflaría el cálculo en los casos en que no aplican, así que se deciden
    // aquí y no se dan por hecho. Por omisión se incluyen, que es como venía
    // calculando antes.
    const incluir20 = esLiquidacion && req.body.incluir_20_dias !== false;
    if (esLiquidacion) {
      const tope = redondea(cfg.salario_minimo * cfg.prima_antiguedad_tope_sm);
      const baseAnt = Math.min(sd, tope);
      const indem = redondea(cfg.indemnizacion_meses * 30 * sdi);
      const antig = redondea(cfg.prima_antiguedad_dias_por_anio * anios * baseAnt);
      partes.push(
        { concepto: `Indemnización ${cfg.indemnizacion_meses} meses (SDI $${sdi})`,
          dias: cfg.indemnizacion_meses * 30, importe: indem });
      if (incluir20)
        partes.push({
          concepto: `${cfg.dias_por_anio_despido} días por año × ${anios} año(s) (SDI)`,
          dias: cfg.dias_por_anio_despido * anios,
          importe: redondea(cfg.dias_por_anio_despido * anios * sdi) });
      partes.push(
        { concepto: `Prima de antigüedad ${cfg.prima_antiguedad_dias_por_anio} días × ${anios} año(s)`
                    + (sd > tope ? ` · topada a ${cfg.prima_antiguedad_tope_sm} salarios mínimos ($${tope})` : ''),
          dias: cfg.prima_antiguedad_dias_por_anio * anios, importe: antig });
    }

    const total = redondea(partes.reduce((a, x) => a + x.importe, 0));

    res.json({
      tipo: esLiquidacion ? 'liquidacion' : 'finiquito',
      nombre, puesto,
      fecha_ingreso: aISO(ing), fecha_baja: aISO(baja),
      dias_trabajados: diasTotales, anios,
      salario_diario: redondea(sd), salario_diario_integrado: sdi,
      factor_integracion: Math.round(factor * 10000) / 10000,
      dias_vacaciones_por_ley: diasVac,
      incluye_20_dias: incluir20,
      partes, total,
      sello: sello(t, ['laboral'])
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/dias-habiles', verHerramientas, async (req, res) => {
  try {
    const a = aFecha(req.query.desde), b = aFecha(req.query.hasta);
    if (!a || !b) return res.status(400).json({ error: 'Indica desde y hasta (YYYY-MM-DD).' });
    if (b < a)    return res.status(400).json({ error: '"Desde" debe ser menor o igual a "hasta".' });
    const conSabado = req.query.sabados === 'true';

    const festivos = new Map();
    for (let y = a.getFullYear(); y <= b.getFullYear(); y++)
      festivosLFT(y).forEach(f => festivos.set(f.fecha, f.nombre));

    let habiles = 0, naturales = 0;
    const detalleFestivos = [];
    for (let d = new Date(a); d <= b; d.setDate(d.getDate() + 1)) {
      naturales++;
      const iso = aISO(d), dow = d.getDay();
      if (festivos.has(iso)) { detalleFestivos.push({ fecha: iso, nombre: festivos.get(iso) }); continue; }
      if (dow === 0) continue;                 // domingo
      if (dow === 6 && !conSabado) continue;   // sábado, salvo que cuente
      habiles++;
    }
    res.json({ desde: aISO(a), hasta: aISO(b), naturales, habiles,
               cuenta_sabado: conSabado, festivos: detalleFestivos });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── RFC ──
// Se revisa la forma y el dígito verificador, que es lo que se puede saber sin
// preguntarle al SAT. Que un RFC esté bien formado no significa que exista ni
// que esté activo: eso lo dice la consulta del SAT, no esta pantalla.
const RFC_CHARS = '0123456789ABCDEFGHIJKLMNÑOPQRSTUVWXYZ Ñ';
function digitoRFC(rfc) {
  const base = rfc.length === 13 ? rfc.slice(0, 12) : rfc.slice(0, 11);
  const dic = '0123456789ABCDEFGHIJKLMN&OPQRSTUVWXYZ'.split('');
  const valor = c => {
    if (c === 'Ñ') return 24;
    const i = dic.indexOf(c);
    return i < 0 ? 0 : (i >= 24 ? i + 1 : i);   // la Ñ ocupa el 24 y recorre el resto
  };
  const relleno = rfc.length === 13 ? base : ' ' + base;
  let suma = 0;
  for (let i = 0; i < 12; i++) suma += valor(relleno[i] === ' ' ? '0' : relleno[i]) * (13 - i);
  const mod = suma % 11;
  if (mod === 0) return '0';
  const dif = 11 - mod;
  return dif === 10 ? 'A' : String(dif);
}

router.get('/rfc/:rfc', verHerramientas, async (req, res) => {
  try {
    const rfc = String(req.params.rfc || '').toUpperCase().replace(/[\s-]/g, '');
    const avisos = [];
    const forma = /^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(rfc);
    if (!forma) return res.json({ rfc, valido: false, motivo: 'La forma no corresponde a un RFC.' });

    const persona = rfc.length === 13 ? 'física' : 'moral';
    const f = rfc.length === 13 ? rfc.slice(4, 10) : rfc.slice(3, 9);
    const aa = +f.slice(0, 2), mm = +f.slice(2, 4), dd = +f.slice(4, 6);
    const fechaOk = mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31;
    if (!fechaOk) avisos.push('La fecha que lleva dentro no es válida.');

    const esperado = digitoRFC(rfc);
    const trae = rfc.slice(-1);
    const digitoOk = esperado === trae;
    if (!digitoOk) avisos.push(`El dígito verificador no cuadra: trae "${trae}" y debería ser "${esperado}".`);

    res.json({
      rfc, valido: forma && fechaOk && digitoOk, persona,
      fecha: fechaOk ? `${aa < 30 ? '20' : '19'}${String(aa).padStart(2, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}` : null,
      digito_esperado: esperado, digito_recibido: trae,
      avisos,
      nota: 'Esto revisa la forma y el dígito verificador. Que esté bien formado no significa que exista ni que esté activo ante el SAT.'
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
