const http = require('http');
const Afip = require('@afipsdk/afip.js');
const { createClient } = require('@supabase/supabase-js');
const { randomUUID } = require('crypto');
const cobro = require('./cobro');

const sb = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// ── QUIÉN PUEDE PEDIR UNA FACTURA ───────────────────────────────────────
//
// La dirección de este servicio viaja dentro de la página de Cyron, que se
// descarga sin login. Hasta ahora /facturar no pedía nada: cualquiera que la
// leyera podía emitir comprobantes reales ante ARCA con el CUIT del comercio,
// y escribir un CAE en cualquier venta con la clave de servicio.
//
// Ahora Cyron manda en cada pedido el token de la sesión de Supabase
// (Authorization: Bearer ...), igual que con el asistente de IA. Acá se
// valida contra la misma base y se exige que sea alguien activo del equipo
// en ops.usuarios: la misma regla que usa la base para todo lo demás
// (ops.es_equipo).
//
// EXIGIR_SESION decide qué pasa con un pedido sin sesión válida:
//   · sin definir o "no" → pasa igual y queda anotado en el log
//   · "si"               → se rechaza y no se emite nada
// Arranca apagado para que desplegar esto no corte la facturación. Orden:
//   1. desplegar esta versión (acepta el encabezado, todavía no lo exige)
//   2. desplegar el Cyron que manda el token
//   3. EXIGIR_SESION=si en las variables de Railway
// GET /salud dice en qué estado está.
const EXIGIR_SESION = /^(si|sí|true|1)$/i.test(String(process.env.EXIGIR_SESION || '').trim());

// Desde qué páginas puede llamar un navegador (por ejemplo la URL de Cyron;
// la app de escritorio abre esa misma URL). Vacío = cualquiera, como antes.
// Es una capa más: lo que protege de verdad es la sesión, porque un pedido
// que no sale de un navegador no mira estos permisos.
const ORIGENES = String(process.env.ORIGENES_PERMITIDOS || '')
  .split(',').map(o => o.trim().replace(/\/+$/, '')).filter(Boolean);

function ponerCors(req, res) {
  const origen = String(req.headers.origin || '').replace(/\/+$/, '');
  if (!ORIGENES.length) {
    res.setHeader('Access-Control-Allow-Origin', '*');
  } else if (origen && ORIGENES.includes(origen)) {
    res.setHeader('Access-Control-Allow-Origin', origen);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  // Authorization tiene que estar acá ANTES de que Cyron empiece a mandarlo:
  // si no, el navegador corta el pedido en la consulta previa y la factura
  // no sale. Por eso este servicio se despliega primero.
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
}

// Devuelve quién pide, o por qué no se le puede creer.
async function quienPide(req) {
  const m = String(req.headers.authorization || '').match(/^Bearer\s+(\S+)$/i);
  if (!m) return { ok: false, codigo: 401, motivo: 'el pedido no trae la sesión del usuario' };
  try {
    const { data, error } = await sb.auth.getUser(m[1]);
    // supabase-js no tira excepción si la base no contesta: devuelve un
    // error sin código HTTP. Eso no es una sesión vencida, y decirle al
    // usuario que vuelva a entrar no arreglaría nada.
    if (error && (error.name === 'AuthRetryableFetchError' || !error.status || error.status >= 500)) {
      return { ok: false, codigo: 503, motivo: 'no se pudo confirmar la sesión (' + error.message + ')' };
    }
    const usuario = data && data.user;
    if (error || !usuario) return { ok: false, codigo: 401, motivo: 'la sesión venció o no es válida' };
    const { data: fila, error: errFila } = await sb.schema('ops').from('usuarios')
      .select('id, activo').eq('id', usuario.id).maybeSingle();
    if (errFila) return { ok: false, codigo: 503, motivo: 'no se pudo confirmar el usuario (' + errFila.message + ')' };
    // Mismo criterio que ops.es_equipo(): activo vacío cuenta como activo.
    if (!fila || fila.activo === false) return { ok: false, codigo: 403, motivo: 'el usuario no es del equipo o está dado de baja' };
    return { ok: true, id: usuario.id, email: usuario.email || null };
  } catch (e) {
    return { ok: false, codigo: 503, motivo: 'no se pudo confirmar la sesión (' + e.message + ')' };
  }
}

// ── Configuración de AFIP SDK ──
// Todas estas variables se cargan desde Railway (Settings → Variables), nunca
// hardcodeadas acá. AFIP_PRODUCTION debe quedar en "false" hasta que probemos
// bien en homologación y estemos seguros de pasar a facturas reales.
//
// Mientras esperamos el certificado propio de Belavita, se puede probar todo
// el flujo con el CUIT de pruebas que da AfipSDK sin necesitar certificado
// (AFIP_CUIT=20409378472, sin AFIP_CERT ni AFIP_KEY). Cuando llegue el
// certificado real, se agregan AFIP_CERT/AFIP_KEY y se cambia AFIP_CUIT al
// de Belavita — no hace falta tocar una sola línea de código para el cambio.
const afip = new Afip({
  CUIT: parseInt(process.env.AFIP_CUIT, 10),
  access_token: process.env.AFIP_ACCESS_TOKEN,
  production: process.env.AFIP_PRODUCTION === 'true',
  ...(process.env.AFIP_CERT ? { cert: process.env.AFIP_CERT } : {}),
  ...(process.env.AFIP_KEY ? { key: process.env.AFIP_KEY } : {}),
});

const TASA_IVA = 0.21;
const IVA_ID_21 = 5; // código AFIP para alícuota 21%

// Tipos de comprobante AFIP (códigos fijos y estándar, no cambian)
//   1  = Factura A  · emisor Responsable Inscripto, receptor RI
//   6  = Factura B  · emisor Responsable Inscripto, receptor CF
//   11 = Factura C  · emisor MONOTRIBUTISTA. No discrimina IVA.
const CBTE_TIPO = { factura_a: 1, factura_b: 6, factura_c: 11 };

// Un punto de venta habilitado en ARCA por sucursal, cargado por variable
// de entorno: PUNTO_VENTA_BV1, PUNTO_VENTA_BV2, PUNTO_VENTA_LOCAL, etc.
//
// Se resuelve al vuelo y no con una lista fija: antes estaban escritas las
// tres sucursales de Belavita, así que un cliente con otro sucursal_id
// nunca encontraba su punto de venta aunque la variable estuviera cargada.
function claveDePuntoVenta(sucursalId) {
  return 'PUNTO_VENTA_' + String(sucursalId || '').toUpperCase().replace(/[^A-Z0-9]/g, '_');
}

function puntoVentaDe(sucursalId) {
  if (!sucursalId) return null;
  const valor = process.env[claveDePuntoVenta(sucursalId)];
  if (!valor) return null;
  const n = parseInt(valor, 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// Cola simple: procesa una factura a la vez, para que dos ventas casi
// simultáneas nunca pidan el mismo número de comprobante a ARCA
let colaFacturacion = Promise.resolve();
function encolar(tarea) {
  const resultado = colaFacturacion.then(tarea, tarea);
  colaFacturacion = resultado.catch(() => {}); // no cortar la cola si una factura falla
  return resultado;
}

function hoyYYYYMMDD() {
  const d = new Date();
  const tz = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
  return tz.toISOString().split('T')[0].replace(/-/g, '');
}

// ── Escrituras en Supabase, con reintento ──────────────────────────────
//
// Por qué existe esto: supabase-js NO tira excepción cuando una escritura
// falla — devuelve { error } y sigue de largo. La versión anterior de este
// archivo no miraba ese error, así que si el guardado se rechazaba (por
// permisos, por red, por lo que fuera) el servicio respondía ok igual y el
// registro fiscal simplemente no quedaba. Eso fue exactamente lo que pasó
// en julio: 235 facturas emitidas y solo 72 registradas.
//
// El reintento es seguro porque las dos escrituras son idempotentes: el
// guardado del comprobante va por upsert contra la clave única
// (punto_venta, tipo_comprobante, numero), y el merge del CAE en la venta
// escribe siempre los mismos valores.
async function conReintento(operacion, intentos = 3) {
  let ultimoError = null;
  for (let i = 1; i <= intentos; i++) {
    try {
      const { error } = await operacion();
      if (!error) return { ok: true };
      ultimoError = error;
    } catch (e) {
      ultimoError = e;
    }
    if (i < intentos) await new Promise(r => setTimeout(r, 400 * i));
  }
  return { ok: false, error: ultimoError };
}

// Deja el dato fiscal dentro de la venta del POS. Va por la función
// ops.registrar_cae porque hace el merge del JSONB del lado del servidor:
// escribir datos_extra entero desde acá pisaría pago_dividido.
//
// Antes esto lo hacía el navegador, que es el peor lugar posible para
// guardar un dato fiscal — se puede cerrar la ventana, caer el wifi o
// vencer la sesión justo en ese momento y el CAE se perdía.
async function anotarEnVenta(ventaPosId, patch) {
  if (!ventaPosId) return { ok: true, omitido: true }; // factura cargada a mano, sin venta asociada
  return conReintento(() =>
    sb.schema('ops').rpc('registrar_cae', { p_venta_id: ventaPosId, p_patch: patch })
  );
}

// ── FACTURA B CON NOMBRE Y DNI (29/12) ──
// Para presentarla en una obra social, el comprobante tiene que decir de
// quién es. Con un DNI de 7 u 8 números la Factura B (o C) va a ARCA a ese
// documento (DocTipo 96); sin DNI, o con uno mal escrito, sale a Consumidor
// Final como siempre. La A sigue pidiendo CUIT.
function dniDe(tipo_comprobante, cliente) {
  if (tipo_comprobante === 'factura_a') return null;
  const d = String((cliente && cliente.dni) || '').replace(/\D/g, '').replace(/^0+/, '');
  return /^\d{7,8}$/.test(d) ? d : null;
}
// (30/12) O con su CUIL (DocTipo 86), que es lo que pide alguna obra social:
// 11 números, de una persona y con el verificador bien. Si no, no va.
function cuilDe(tipo_comprobante, cliente) {
  if (tipo_comprobante === 'factura_a') return null;
  const c = String((cliente && cliente.cuil) || '').replace(/\D/g, '');
  if (!/^2[0-7]\d{9}$/.test(c)) return null;
  const suma = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2].reduce((s, p, i) => s + p * Number(c[i]), 0);
  return (11 - suma % 11) % 11 === Number(c[10]) ? c : null;
}

// Arma y emite un comprobante — separado de la parte HTTP para poder
// testearlo o reusarlo fácil
async function emitirComprobante({ sucursal_id, punto_venta, tipo_comprobante, total, cliente }) {
  const puntoVenta = punto_venta || puntoVentaDe(sucursal_id);
  // El mensaje dice EXACTAMENTE la variable que hay que crear: si dijera
  // otra —por ejemplo con un guion donde va un guion bajo— quien la copie
  // cargaría una que el código nunca va a leer.
  if (!puntoVenta) throw new Error(`No hay punto de venta configurado para "${sucursal_id}". Definí ${claveDePuntoVenta(sucursal_id)} en Railway.`);

  const cbteTipo = CBTE_TIPO[tipo_comprobante];
  if (!cbteTipo) throw new Error(`tipo_comprobante inválido: "${tipo_comprobante}" (esperaba factura_a, factura_b o factura_c)`);

  const esFacturaA = tipo_comprobante === 'factura_a';
  const esFacturaC = tipo_comprobante === 'factura_c';

  const cuil = cuilDe(tipo_comprobante, cliente);
  const dni = cuil ? null : dniDe(tipo_comprobante, cliente);

  // ── Los importes ────────────────────────────────────────────────────
  // FACTURA A y B: el emisor es Responsable Inscripto y SÍ discrimina IVA.
  // El total del mostrador ya lo lleva adentro, así que se separa.
  //
  // FACTURA C: el emisor es monotributista y NO discrimina IVA. Según las
  // especificaciones del WSFEv1:
  //   · ImpNeto  = el subtotal, o sea el total (ImpTotal = ImpNeto + ImpTrib)
  //   · ImpIVA   = 0
  //   · ImpOpEx  = 0
  //   · el array Iva NO se informa  → error 10071 si se manda igual
  //
  // Dividir el total por 1,21 en una Factura C sería declarar un importe
  // menor al que se cobró.
  const neto = esFacturaC ? total : Math.round((total / (1 + TASA_IVA)) * 100) / 100;
  const iva  = esFacturaC ? 0     : Math.round((total - neto) * 100) / 100;

  const data = {
    PtoVta: puntoVenta,
    CbteTipo: cbteTipo,
    Concepto: 1, // Productos
    DocTipo: esFacturaA ? 80 : cuil ? 86 : dni ? 96 : 99, // 80 = CUIT, 86 = CUIL, 96 = DNI, 99 = Consumidor Final
    DocNro: esFacturaA ? parseInt(cliente?.cuit, 10) : cuil || dni ? parseInt(cuil || dni, 10) : 0,
    ImpTotal: total,
    ImpTotConc: 0,
    ImpNeto: neto,
    ImpOpEx: 0,
    ImpIVA: iva,
    ImpTrib: 0,
    MonId: 'PES',
    MonCotiz: 1,
    CbteFch: parseInt(hoyYYYYMMDD(), 10),
    // El array de alícuotas solo va en A y B. En C su sola presencia hace
    // que ARCA rechace el comprobante con el error 10071.
    ...(esFacturaC ? {} : { Iva: [{ Id: IVA_ID_21, BaseImp: neto, Importe: iva }] }),
    // Campo obligatorio desde RG 5616 — 1: Responsable Inscripto, 5: Consumidor Final
    CondicionIVAReceptorId: esFacturaA ? 1 : 5,
  };

  // Lo mismo que createNextVoucher del SDK, en sus dos pasos. Así se sabe
  // dónde falló: si no se pudo leer el último número, la factura no salió
  // seguro; si falló al pedirla, puede haber salido igual (e.dudosa).
  const numero = (await afip.ElectronicBilling.getLastVoucher(puntoVenta, cbteTipo)) + 1;
  let res;
  try {
    res = await afip.ElectronicBilling.createVoucher({ ...data, CbteDesde: numero, CbteHasta: numero });
  } catch (e) {
    if (cobro.quedaEnDuda(e)) e.dudosa = true;
    throw e;
  }
  if (!res || !res.CAE) throw new Error('ARCA no dio el CAE');

  return {
    cae: res.CAE,
    cae_vencimiento: res.CAEFchVto,
    numero,
    punto_venta: puntoVenta,
    tipo_comprobante,
    importe_total: total,
    importe_neto: neto,
    importe_iva: iva,
    // Solo si fue a ARCA con ese documento: el ticket y su QR lo dicen.
    ...(dni ? { cliente_dni: dni } : {}),
    ...(cuil ? { cliente_cuil: cuil } : {}),
  };
}

// ── ANTES DE EMITIR: LA VENTA ──────────────────────────────────────────

const ops = () => sb.schema('ops');

// Lee con tres intentos. Si no se puede leer, NO se emite: preferimos una
// factura para hacer después que una por una venta que no se cobró.
async function leer(consulta) {
  let error = null;
  for (let i = 1; i <= 3; i++) {
    try {
      const r = await consulta();
      if (!r.error) return r.data;
      error = r.error;
    } catch (e) { error = e; }
    if (i < 3) await new Promise(ok => setTimeout(ok, 300 * i));
  }
  throw new Error('no se pudo leer la venta en la base (' + (error?.message || error) + ')');
}
const leerVenta = id => leer(() => ops().from('ventas_pos').select('*').eq('id', id).maybeSingle());

// Las que emitió este proceso, por si la base no pudo guardar ninguno de los
// dos registros: un segundo pedido de la misma venta no saca otra.
const EMITIDAS = new Map();
function recordarEmitida(id, r) {
  EMITIDAS.set(String(id), r);
  if (EMITIDAS.size > 500) EMITIDAS.delete(EMITIDAS.keys().next().value);
}

// La factura que la venta ya tiene, o null. Manda el registro fiscal.
async function facturaDe(v) {
  const filas = await leer(() => ops().from('facturas_emitidas').select('*').eq('venta_pos_id', v.id).order('id').limit(1));
  const f = filas && filas[0];
  if (f && f.cae) {
    return { cae: f.cae, cae_vencimiento: f.cae_vencimiento, numero: f.numero, punto_venta: f.punto_venta,
      tipo_comprobante: f.tipo_comprobante, importe_total: Number(f.importe_total), importe_neto: Number(f.importe_neto),
      importe_iva: Number(f.importe_iva), cliente_cuit: f.cliente_cuit || null };
  }
  const dx = v.datos_extra || {};
  if (dx.cae) {
    return { cae: dx.cae, cae_vencimiento: dx.cae_vencimiento || null, numero: dx.numero_comprobante || null, punto_venta: dx.punto_venta || null,
      tipo_comprobante: dx.tipo_comprobante_detalle || null, importe_total: Number(v.monto_total) || 0,
      importe_neto: dx.importe_neto ?? null, importe_iva: dx.importe_iva ?? null, cliente_cuit: dx.cliente_cuit || null,
      ...(dx.cliente_dni ? { cliente_dni: dx.cliente_dni } : {}),
      ...(dx.cliente_cuil ? { cliente_cuil: dx.cliente_cuil } : {}) };
  }
  return EMITIDAS.get(String(v.id)) || null;
}

const datosFiscales = (r, cliente) => ({
  cae: r.cae,
  cae_vencimiento: r.cae_vencimiento,
  numero_comprobante: r.numero,
  punto_venta: r.punto_venta,
  importe_iva: r.importe_iva,
  importe_neto: r.importe_neto,
  tipo_comprobante_detalle: r.tipo_comprobante,
  cliente_cuit: cliente?.cuit || null,
  cliente_direccion: cliente?.direccion || null,
  ...(r.cliente_cuil ? { cliente_cuil: r.cliente_cuil } : {}),
  ...(r.cliente_dni ? { cliente_dni: r.cliente_dni } : {}),
  ...(r.cliente_dni || r.cliente_cuil ? { cliente_nombre_factura: String(cliente?.razon_social || '').slice(0, 120) || null } : {}),
});

// Un pedido de factura, de punta a punta. Corre SIEMPRE adentro de la cola:
// mirar si la venta ya tiene factura, emitirla y guardarla es una sola cosa,
// así dos pedidos de la misma venta (dos ventanas, la caja y el reloj) no
// sacan dos.
async function facturarPedido(pedido) {
  const ventaId = pedido.venta_pos_id || null;
  let payload = pedido, pf = null, propia = false;

  if (ventaId) {
    const v = await leerVenta(ventaId);
    if (!v) return { ok: false, error: 'No se encontró esa venta: no se emitió nada.' };

    const ya = await facturaDe(v);
    if (ya) {
      // Si el dato no había quedado copiado en la venta, se copia ahora.
      const { cliente_cuit, ...r } = ya;
      if (!v.datos_extra?.cae) await anotarEnVenta(ventaId, datosFiscales(ya, { cuit: cliente_cuit, direccion: v.datos_extra?.para_facturar?.cliente?.direccion }));
      return { ok: true, ...r, ya_estaba: true };
    }
    if (v.cancelada) return { ok: false, error: 'Esa venta está anulada: no se emitió nada.' };

    pf = v.datos_extra?.para_facturar || null;
    const falta = cobro.faltaCobrar(v);
    if (falta) {
      // No se emite. Queda anotado qué factura hay que hacer cuando se cobre.
      if (!pf?.al_cobrar) {
        await anotarEnVenta(ventaId, { para_facturar: { tipo: pedido.tipo_comprobante, cliente: pedido.cliente || null, al_cobrar: true } });
      }
      console.log(`⏸ Venta ${ventaId}: no se factura, ${falta}`);
      return { ok: false, espera_pago: true, error: `No se emitió: ${falta}. La factura sale cuando se cobre.` };
    }

    if (pf?.al_cobrar) {
      if (v.factura_revision && !pedido.repetir) {
        return { ok: false, error: 'Esa venta ya la resolvió el dueño en «Facturas sin CAE»: no se emitió nada.' };
      }
      if (pf.pedida_en && !pedido.repetir) {
        return { ok: false, dudosa: true, error: 'Esa factura ya se pidió y no llegó la respuesta de ARCA: puede haber salido.' };
      }
      payload = { ...pedido, sucursal_id: v.sucursal_id, total: Number(v.monto_total) || 0,
        tipo_comprobante: pf.tipo || pedido.tipo_comprobante, cliente: pf.tipo ? (pf.cliente || null) : (pedido.cliente || null) };
      if (!pedido.repetir) {
        // Se reserva en la base antes de ir a ARCA. Si el servicio se corta
        // justo ahí, al volver no la pide de nuevo sin saber si salió.
        const turno = randomUUID();
        pf = { ...pf, pedida_en: new Date().toISOString(), turno };
        const reserva = await anotarEnVenta(ventaId, { para_facturar: pf });
        if (!reserva.ok) throw new Error('no se pudo reservar la venta en la base (' + (reserva.error?.message || reserva.error) + ')');
        propia = true;
        const otra = await leerVenta(ventaId);
        if (!otra || otra.datos_extra?.para_facturar?.turno !== turno) {
          return { ok: false, error: 'Esa venta la está facturando otro proceso: no se pidió nada.' };
        }
      }
    }
  }

  // Suelta la reserva cuando ARCA contestó que no: el reloj la vuelve a pedir.
  const alFallar = async (e) => {
    const patch = {
      factura_error: String(e.message || 'error desconocido').slice(0, 300),
      factura_error_at: new Date().toISOString(),
    };
    if (pf?.al_cobrar && propia) {
      const { pedida_en, turno, ...suelta } = pf;
      // En duda, la reserva se vuelve a escribir: el servidor del posnet guarda
      // datos_extra entero y pudo pisarla mientras ARCA contestaba.
      patch.para_facturar = e.dudosa ? pf
        : { ...suelta, intentos: (Number(pf.intentos) || 0) + 1, ultimo_intento: patch.factura_error_at };
    }
    // La factura no salió. Antes esto moría en un mensaje que el vendedor
    // veía una vez y desaparecía; queda anotado en la venta, así la pantalla
    // de revisión puede mostrarlo después.
    const r = await anotarEnVenta(ventaId, patch);
    if (!r.ok) console.error('❌ Tampoco se pudo anotar el error en la venta:', r.error?.message || r.error);
  };

  let resultado;
  try {
    resultado = await emitirComprobante(payload);
  } catch (e) {
    await alFallar(e);
    throw e;
  }
  if (ventaId) recordarEmitida(ventaId, { ...resultado, cliente_cuit: payload.cliente?.cuit || null });

  // ── A partir de acá la factura YA EXISTE en ARCA ──
  // Todo lo que siga puede fallar, pero nunca debe hacernos responder
  // que la factura no salió: si el POS creyera que falló, la volvería
  // a emitir y tendríamos un comprobante duplicado ante ARCA. Los
  // problemas de guardado viajan en "aviso", no en "ok".
  const avisos = [];

  // 1. Registro fiscal propio. Upsert contra la clave única del
  //    comprobante, así un reintento nunca duplica la fila.
  const guardado = await conReintento(() =>
    sb.schema('ops').from('facturas_emitidas').upsert({
      sucursal_id: payload.sucursal_id,
      venta_pos_id: ventaId,
      punto_venta: resultado.punto_venta,
      tipo_comprobante: resultado.tipo_comprobante,
      numero: resultado.numero,
      cae: resultado.cae,
      cae_vencimiento: resultado.cae_vencimiento,
      importe_total: resultado.importe_total,
      importe_neto: resultado.importe_neto,
      importe_iva: resultado.importe_iva,
      cliente_cuit: payload.cliente?.cuit || null,
      cliente_razon_social: payload.cliente?.razon_social || null,
    }, { onConflict: 'punto_venta,tipo_comprobante,numero' })
  );
  if (!guardado.ok) {
    console.error('❌ No se pudo guardar en facturas_emitidas:', guardado.error?.message || guardado.error);
    avisos.push('el comprobante salió pero no se pudo guardar en el registro fiscal');
  }

  // 2. El dato fiscal dentro de la venta, para el ticket y las
  //    pantallas. Mismos nombres de campo que usaba el frontend.
  const anotado = await anotarEnVenta(ventaId, datosFiscales(resultado, payload.cliente));
  if (!anotado.ok) {
    console.error('❌ No se pudo anotar el CAE en la venta:', anotado.error?.message || anotado.error);
    avisos.push('el comprobante salió pero no quedó anotado en la venta');
  }

  return { ok: true, ...resultado, ...(avisos.length ? { aviso: avisos.join(' · ') } : {}) };
}

// ── EL RELOJ: LAS COBRADAS QUE QUEDARON SIN FACTURA ────────────────────
// Solo toca ventas con la marca al_cobrar. FACTURAR_AL_COBRAR=no lo apaga
// (el control de arriba sigue igual). En un entorno de prueba de Railway que
// copie estas variables tampoco corre: dos relojes sobre la misma base podrían
// pedir la misma factura a la vez.
const ENTORNO = String(process.env.RAILWAY_ENVIRONMENT_NAME || '').trim().toLowerCase();
const RELOJ_ACTIVO = !/^(no|0|false)$/i.test(String(process.env.FACTURAR_AL_COBRAR || '').trim())
  && (!ENTORNO || ENTORNO === 'production');
const RELOJ_MS = Number(process.env.FACTURAR_AL_COBRAR_MS) || 20000;
const DUDOSAS_VISTAS = new Set();
let REVISANDO = false;
async function facturarCobradas() {
  if (REVISANDO) return;
  REVISANDO = true;
  try {
    const desde = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await ops().from('ventas_pos').select('*')
      .eq('estado_pago', 'confirmado').not('cancelada', 'is', true)
      .eq('datos_extra->para_facturar->>al_cobrar', 'true').is('datos_extra->>cae', null)
      .gte('created_at', desde).order('id').limit(100);
    if (error) { console.error('[al cobrar] no se pudo leer la base:', error.message); return; }
    for (const v of data || []) {
      const pf = v.datos_extra.para_facturar;
      if (v.factura_revision || cobro.faltaCobrar(v)) continue;   // el dueño ya la resolvió, o no se cobró
      if (pf.pedida_en) {
        // En duda: no se vuelve a pedir sola. Se mira una vez por si el
        // comprobante está en el registro y solo faltaba copiarlo.
        if (DUDOSAS_VISTAS.has(v.id) || Date.now() - new Date(pf.pedida_en).getTime() < 3 * 60000) continue;
        DUDOSAS_VISTAS.add(v.id);
      } else if (!cobro.tocaReintentar(pf)) continue;
      try {
        const r = await encolar(() => facturarPedido({ venta_pos_id: v.id }));
        if (r.ok && !r.ya_estaba) console.log(`🧾 Venta ${v.id} facturada al cobrarse · CAE ${r.cae}`);
        else if (!r.ok) console.warn(`[al cobrar] venta ${v.id}: ${r.error}`);
      } catch (e) { console.error(`[al cobrar] venta ${v.id}:`, e.message); }
    }
  } catch (e) {
    console.error('[al cobrar]', e.message);
  } finally { REVISANDO = false; }
}

const server = http.createServer(async (req, res) => {
  ponerCors(req, res);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // ── Chequeo de salud + estado de los servidores de ARCA ──
  // También dice si /facturar ya exige la sesión: es lo que hay que mirar
  // antes de desplegar el Cyron que manda el token, y después de prender
  // EXIGIR_SESION.
  if (req.method === 'GET' && req.url === '/salud') {
    const proteccion = {
      sesion: EXIGIR_SESION ? 'exigida' : 'sin exigir (falta EXIGIR_SESION=si)',
      origenes: ORIGENES.length ? ORIGENES : 'cualquiera',
      posnet: 'factura recién con el pago aprobado' + (RELOJ_ACTIVO ? '' : ' (reloj apagado)'),
    };
    try {
      const estadoArca = await afip.ElectronicBilling.getServerStatus();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, ambiente: afip.options.production ? 'PRODUCCIÓN' : 'homologación', ...proteccion, arca: estadoArca }));
    } catch (e) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: e.message, ...proteccion }));
    }
    return;
  }

  // ── Emitir un comprobante ──
  if (req.method === 'POST' && req.url === '/facturar') {
    // Primero quién lo pide. Si no se le puede creer y la sesión es
    // obligatoria, se corta acá: no se lee nada ni se llama a ARCA, así
    // que no hay comprobante a medias. Cyron lo muestra como "facturar a
    // mano después", igual que cualquier factura que no salió.
    const quien = await quienPide(req);
    if (!quien.ok) {
      if (EXIGIR_SESION) {
        console.warn(`⛔ /facturar rechazado: ${quien.motivo}`);
        res.writeHead(quien.codigo, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: `No se emitió: ${quien.motivo}. Volvé a iniciar sesión en Cyron y facturala de nuevo.` }));
        return;
      }
      console.warn(`⚠ /facturar sin sesión válida (${quien.motivo}). Pasa porque EXIGIR_SESION no está prendido.`);
    } else {
      console.log(`🧾 Factura pedida por ${quien.email || quien.id}`);
    }

    let body = '';
    req.on('data', chunk => body += chunk);
    req.on('end', async () => {
      let payload;
      try { payload = JSON.parse(body); }
      catch { res.writeHead(400, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: 'JSON inválido' })); return; }

      try {
        const r = await encolar(() => facturarPedido(payload));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(r));
      } catch (e) {
        console.error('❌ Error al facturar:', e.message, e.data || '');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: e.message, detalle: e.data || null, ...(e.dudosa ? { dudosa: true } : {}) }));
      }
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'Ruta no encontrada. Usá POST /facturar o GET /salud' }));
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`🧾 Belavita Facturación escuchando en el puerto ${PORT}`);
  console.log(`📍 Ambiente: ${afip.options.production ? 'PRODUCCIÓN (facturas reales)' : 'HOMOLOGACIÓN (pruebas, no válidas fiscalmente)'}`);
  console.log(EXIGIR_SESION
    ? '🔒 /facturar exige la sesión de un usuario activo del equipo'
    : '⚠ /facturar todavía NO exige sesión: prendé EXIGIR_SESION=si cuando Cyron ya mande el token');
  if (ORIGENES.length) console.log(`🌐 Navegadores permitidos: ${ORIGENES.join(', ')}`);
  if (RELOJ_ACTIVO) setInterval(facturarCobradas, RELOJ_MS);
  console.log(RELOJ_ACTIVO ? '💳 Las ventas de posnet se facturan al cobrarse' : '⚠ Reloj de facturas al cobrarse APAGADO (FACTURAR_AL_COBRAR=no, o no es producción)');
});
