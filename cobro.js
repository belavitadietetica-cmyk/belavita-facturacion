'use strict';
// ── LA FACTURA SALE CUANDO SE COBRA (23/12/2026) ───────────────────────
//
// Una venta con posnet (ePagos o Mercado Pago) se guarda "pendiente" y se
// cobra después. Antes Cyron pedía la factura apenas se guardaba: si el
// posnet fallaba, vencía o se cancelaba, quedaba una factura en ARCA por
// plata que nunca entró.
//
// Cyron ahora la pide recién con el pago aprobado, y este servicio lo
// comprueba por su cuenta, porque es el único que habla con ARCA. Antes de
// emitir mira la venta en la base:
//   · ya tiene factura          → devuelve esa, no hace otra
//   · está anulada              → no emite
//   · es de posnet y no se cobró → no emite, y deja anotado que sale al cobrarse
//
// Además, cada 20 segundos busca las ventas cobradas que quedaron con esa
// marca y las factura. Así un pago que se aprueba tarde, o con la caja
// cerrada o recargada, también termina con su factura, una sola.
//
// La marca es datos_extra.para_facturar de la venta:
//   { tipo, cliente, al_cobrar: true,
//     pedida_en, turno      → se le está pidiendo a ARCA (o no se sabe si salió)
//     intentos, ultimo_intento → ARCA contestó que no: se prueba de nuevo solo }

// Lo que dice que el posnet NO cobró.
const SIN_COBRO = ['rechazado', 'cancelado', 'vencido', 'devuelto'];
const MAX_INTENTOS = 8;

function esDePosnet(v) {
  const dx = (v && v.datos_extra) || {};
  return !!v && (v.medio_pago === 'epagos' || (v.medio_pago === 'mercado_pago' && dx.mp_modo === 'posnet'));
}

// Por qué una venta todavía no se puede facturar, o null si se puede.
// Lo que no es de posnet (efectivo, transferencia, fiado, dividido) sigue
// como siempre: no se frena acá.
function faltaCobrar(v) {
  if (!esDePosnet(v)) return null;
  if (v.estado_pago !== 'confirmado') return 'el posnet todavía no aprobó el pago';
  // Confirmada a mano con el posnet diciendo que no: tampoco. Un pago de
  // verdad deja su número en confirmado_por_mp_payment_id.
  const p = (v.datos_extra && v.datos_extra.posnet) || {};
  if (!v.confirmado_por_mp_payment_id && SIN_COBRO.includes(p.estado)) return `el posnet figura ${p.estado}`;
  return null;
}

// Cuánto se espera antes de volver a pedir una que ARCA rechazó o no pudo
// atender: 1, 2, 4, 8… minutos, hasta una hora.
function tocaReintentar(pf, ahora = Date.now()) {
  const n = Number(pf && pf.intentos) || 0;
  if (!n) return true;
  if (n >= MAX_INTENTOS) return false;
  const ultimo = new Date(pf.ultimo_intento || 0).getTime() || 0;
  return ahora - ultimo >= Math.min(60, 2 ** (n - 1)) * 60000;
}

// El pedido le llegó a ARCA (o pudo llegarle) y no volvió la respuesta: la
// factura pudo haber salido.
//
// Cuando ARCA contesta que no, el SDK tira un AfipWebServiceError con el código
// de ARCA (10015, 10016, 600…) y SIN status: eso es un no seguro. Los 500 a 502
// son errores internos de ARCA y ahí sí no se sabe. Un 4xx es el servicio del
// SDK que no la mandó.
function quedaEnDuda(e) {
  const m = String((e && e.message) || '');
  const codigo = Number(e && e.code);
  if (codigo > 0) return codigo >= 500 && codigo <= 502;
  if (/ENOTFOUND|ECONNREFUSED|EAI_AGAIN/i.test(m)) return false;   // ni salió
  const s = Number(e && e.status) || 0;
  return !s || s >= 500 || s === 408;
}

module.exports = { esDePosnet, faltaCobrar, tocaReintentar, quedaEnDuda, SIN_COBRO, MAX_INTENTOS };
