// Pruebas de «la factura sale cuando se cobra» (23/12/2026).
//
// Uso: npm install && npm test
//
// Una base de mentira con memoria (ventas_pos, facturas_emitidas y
// registrar_cae) y un ARCA de mentira (pruebas/arca-falso.js). No sale nada a
// ARCA ni a ningún posnet. Sale con código 1 si algo falla.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const PB = 54331, PS = 3998, AQUI = __dirname;
const MODO = path.join(os.tmpdir(), `arca-modo-${process.pid}`);
const arca = (m) => fs.writeFileSync(MODO, m);

// ── La base ──
let ventas = [], facturas = [], fallar = null, base;
const venta = (id) => ventas.find((v) => v.id === id);
const mezclar = (v, p) => { v.datos_extra = { ...(v.datos_extra || {}), ...p }; };
const leerCampo = (v, c) => { // datos_extra->para_facturar->>al_cobrar
  const partes = c.split(/->>?/); let x = v[partes[0]];
  for (const k of partes.slice(1)) x = x == null ? null : x[k];
  return x == null ? null : (/->>/.test(c) ? String(x) : x);
};
function filtrar(filas, q) {
  return filas.filter((f) => [...q.entries()].every(([k, val]) => {
    if (['select', 'order', 'limit', 'on_conflict', 'columns'].includes(k)) return true;
    const x = leerCampo(f, k);
    if (val.startsWith('eq.')) return String(x) === val.slice(3);
    if (val === 'is.null') return x == null;
    if (val === 'not.is.true') return x !== true;
    if (val.startsWith('gte.')) return new Date(x) >= new Date(val.slice(4));
    throw new Error('filtro no previsto: ' + k + '=' + val);
  }));
}
function levantarBase() {
  return new Promise((ok) => {
    base = http.createServer((req, res) => {
      let c = '';
      req.on('data', (d) => (c += d));
      req.on('end', () => {
        const u = new URL(req.url, 'http://x');
        const json = (n, o) => { res.writeHead(n, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
        if (fallar && fallar(req.method, u.pathname)) return json(500, { message: 'base caída (prueba)' });
        if (req.method === 'GET' && u.pathname === '/rest/v1/ventas_pos') return json(200, filtrar(ventas, u.searchParams));
        if (req.method === 'GET' && u.pathname === '/rest/v1/facturas_emitidas') return json(200, filtrar(facturas, u.searchParams));
        if (req.method === 'POST' && u.pathname === '/rest/v1/facturas_emitidas') { facturas.push(JSON.parse(c)); return json(201, []); }
        if (req.method === 'POST' && u.pathname === '/rest/v1/rpc/registrar_cae') {
          const { p_venta_id, p_patch } = JSON.parse(c); const v = venta(p_venta_id);
          if (v) mezclar(v, p_patch);
          return json(200, !!v);
        }
        return json(404, { message: 'no previsto ' + req.method + ' ' + u.pathname });
      });
    });
    base.listen(PB, ok);
  });
}

// ── El servicio ──
let srv, log = '';
function levantar(env = {}) {
  log = '';
  return new Promise((ok, mal) => {
    srv = spawn(process.execPath, ['-r', path.join(AQUI, 'arca-falso.js'), path.join(AQUI, '..', 'server.js')], {
      env: { PATH: process.env.PATH, PORT: String(PS), SUPABASE_URL: `http://127.0.0.1:${PB}`, SUPABASE_SERVICE_KEY: 'falsa',
        AFIP_CUIT: '20409378472', PUNTO_VENTA_L1: '3', ARCA_FALSO_MODO: MODO, FACTURAR_AL_COBRAR: 'no', ...env },
    });
    const ver = (d) => { log += d; if (/escuchando/.test(log)) ok(); };
    srv.stdout.on('data', ver); srv.stderr.on('data', (d) => (log += d));
    srv.on('exit', (n) => mal(new Error('se cerró ' + n + '\n' + log)));
  });
}
const bajar = () => new Promise((ok) => { srv.removeAllListeners('exit'); srv.on('exit', ok); srv.kill('SIGKILL'); });
async function pedir(cuerpo) {
  const r = await fetch(`http://127.0.0.1:${PS}/facturar`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(cuerpo) });
  return r.json();
}
const espera = (ms) => new Promise((ok) => setTimeout(ok, ms));
const emitidas = () => (log.match(/ARCA_EMITIO/g) || []).length;

let sig = 100, fallas = 0;
function nueva(cambios = {}, extra = {}) {
  const v = { id: ++sig, sucursal_id: 'l1', medio_pago: 'epagos', estado_pago: 'pendiente', cancelada: false, monto_total: 12500,
    tipo_comprobante: 'factura', confirmado_por_mp_payment_id: null, factura_revision: null, created_at: new Date().toISOString(),
    datos_extra: { ep_modo: 'posnet', para_facturar: { tipo: 'factura_b', cliente: null, al_cobrar: true }, ...extra }, ...cambios };
  ventas.push(v); return v;
}
const pedido = (v, mas = {}) => ({ sucursal_id: 'l1', tipo_comprobante: 'factura_b', total: v.monto_total, venta_pos_id: v.id, cliente: null, ...mas });
const cobrada = (v) => { v.estado_pago = 'confirmado'; v.confirmado_por_mp_payment_id = 'epagos:' + v.id; };
function chequear(n, ok, d) { console.log((ok ? '  ✓ ' : '  ✗ ') + n + (ok ? '' : '  → ' + JSON.stringify(d))); if (!ok) fallas++; }
const deVenta = (v) => facturas.filter((f) => f.venta_pos_id === v.id).length;

(async () => {
  await levantarBase(); arca('ok'); await levantar();
  let v, r, n;

  console.log('\n1 · Sin cobro no hay factura');
  for (const [nombre, estado] of [['esperando en el posnet', 'en_posnet'], ['rechazada', 'rechazado'], ['vencida', 'vencido'], ['cancelada en la caja', 'cancelado'], ['no llegó al posnet', 'error']]) {
    v = nueva({}, { posnet: { estado } }); n = emitidas(); r = await pedir(pedido(v));
    chequear(`ePagos ${nombre}: no emite`, !r.ok && r.espera_pago && emitidas() === n && !v.datos_extra.cae && !v.datos_extra.factura_error, r);
  }
  v = nueva({ medio_pago: 'mercado_pago' }, { ep_modo: undefined, mp_modo: 'posnet' }); n = emitidas(); r = await pedir(pedido(v));
  chequear('posnet de Mercado Pago sin cobrar: no emite', r.espera_pago && emitidas() === n, r);
  v = nueva({ datos_extra: { ep_modo: 'posnet' } }); r = await pedir(pedido(v, { tipo_comprobante: 'factura_a', cliente: { cuit: '20111111112', razon_social: 'Uno SA' } }));
  chequear('una caja con la versión vieja: no emite y deja anotado qué factura hacer', r.espera_pago && v.datos_extra.para_facturar?.al_cobrar === true
    && v.datos_extra.para_facturar.tipo === 'factura_a' && v.datos_extra.para_facturar.cliente.cuit === '20111111112', v.datos_extra);
  v = nueva({ estado_pago: 'confirmado' }, { posnet: { estado: 'rechazado' } }); n = emitidas(); r = await pedir(pedido(v));
  chequear('confirmada a mano con el posnet «rechazado»: no emite', r.espera_pago && emitidas() === n, r);
  v = nueva({ cancelada: true, estado_pago: 'confirmado' }); n = emitidas(); r = await pedir(pedido(v));
  chequear('anulada: no emite', !r.ok && emitidas() === n && /anulada/.test(r.error), r);
  r = await pedir({ ...pedido({ id: 999999, monto_total: 1 }) });
  chequear('una venta que no existe: no emite', !r.ok && emitidas() === n, r);

  console.log('\n2 · Cobrada: una sola factura');
  v = nueva(); cobrada(v); r = await pedir(pedido(v, { total: 1 }));
  chequear('emite, por el total de la venta (no por el que mandan)', r.ok && r.cae && r.importe_total === 12500 && deVenta(v) === 1 && v.datos_extra.cae === r.cae, r);
  n = emitidas(); const r2 = await pedir(pedido(v));
  chequear('pedirla de nuevo devuelve la misma', r2.ok && r2.ya_estaba && r2.cae === r.cae && r2.numero === r.numero && emitidas() === n, r2);
  v = nueva(); cobrada(v); n = emitidas(); const rs = await Promise.all([1, 2, 3].map(() => pedir(pedido(v))));
  chequear('tres pedidos a la vez: una sola', emitidas() === n + 1 && new Set(rs.map((x) => x.cae)).size === 1 && rs.every((x) => x.ok), rs);
  v = nueva({ medio_pago: 'efectivo', estado_pago: 'confirmado' }, { posnet: { estado: 'cancelado' } }); r = await pedir(pedido(v));
  chequear('se cobró en efectivo después de cancelar el posnet: emite', r.ok && deVenta(v) === 1, r);
  v = nueva({ estado_pago: 'confirmado' }, { posnet: { estado: 'en_posnet' } }); r = await pedir(pedido(v));
  chequear('confirmada a mano sin que el posnet diga que no: emite', r.ok, r);
  v = nueva({ estado_pago: 'confirmado' }, { posnet: { estado: 'cancelado' } }); v.confirmado_por_mp_payment_id = 'epagos:9'; r = await pedir(pedido(v));
  chequear('se canceló en la caja y pagó igual: emite', r.ok, r);

  console.log('\n3 · Lo demás, como siempre');
  for (const [nombre, c] of [['efectivo', { medio_pago: 'efectivo', estado_pago: 'confirmado' }], ['transferencia sin confirmar', { medio_pago: 'mercado_pago' }],
    ['pago dividido', { medio_pago: 'dividido' }], ['fiado', { medio_pago: 'cuenta_corriente' }], ['pedido online por ePagos', { medio_pago: 'epagos', estado_pago: 'confirmado' }]]) {
    v = nueva({ ...c, datos_extra: null }); r = await pedir(pedido(v));
    chequear(`${nombre}: emite en el momento`, r.ok && deVenta(v) === 1 && r.importe_total === 12500, r);
  }
  n = emitidas(); r = await pedir({ sucursal_id: 'l1', tipo_comprobante: 'factura_b', total: 500, venta_pos_id: null });
  chequear('una factura sin venta: emite', r.ok && emitidas() === n + 1, r);

  console.log('\n3 bis · Factura B con nombre y DNI (29/12)');
  const doc = () => (log.match(/ARCA_DOC (.*)/g) || []).pop();
  const conDni = (dni, mas = {}) => pedido(nueva({ medio_pago: 'efectivo', estado_pago: 'confirmado', datos_extra: { origen: 'encargo' } }),
    { cliente: { razon_social: 'Marcela Pérez', dni }, ...mas });
  let p = conDni('30.123.456', { total: 33800 }); r = await pedir(p); v = venta(p.venta_pos_id);
  chequear('va a ARCA al DNI, como consumidor final', r.ok && doc() === 'ARCA_DOC 96 30123456 5' && r.cliente_dni === '30123456', [r, doc()]);
  chequear('por el total que se le pide (un encargo con algo sacado), una sola', r.importe_total === 33800 && deVenta(v) === 1, r);
  chequear('queda en la venta y el nombre en el registro', v.datos_extra.cliente_dni === '30123456' && v.datos_extra.cliente_nombre_factura === 'Marcela Pérez' && v.datos_extra.origen === 'encargo'
    && facturas.find((f) => f.venta_pos_id === v.id).cliente_razon_social === 'Marcela Pérez', v.datos_extra);
  n = emitidas(); r = await pedir(p); chequear('repetirla no saca otra', r.ok && r.ya_estaba && emitidas() === n, r);
  for (const [nm, d] of [['sin DNI', undefined], ['vacío', ''], ['corto', '12345'], ['un CUIT', '20301234561'], ['letras', 'abc']]) {
    r = await pedir(conDni(d)); chequear(`DNI ${nm}: a Consumidor Final, sin documento`, r.ok && doc() === 'ARCA_DOC 99 0 5' && !('cliente_dni' in r), [r, doc()]);
  }
  p = conDni('30123456', { tipo_comprobante: 'factura_a' }); p.cliente.cuit = '20111111112'; r = await pedir(p);
  chequear('la A sigue yendo al CUIT', r.ok && doc() === 'ARCA_DOC 80 20111111112 1' && !('cliente_dni' in r), [r, doc()]);

  console.log('\n3 ter · Factura B con CUIL (30/12)');
  const conCuil = (cuil, mas = {}) => { const x = conDni(undefined, mas); x.cliente.cuil = cuil; return x; };
  p = conCuil('20-30123456-3', { total: 33800 }); r = await pedir(p); v = venta(p.venta_pos_id);
  chequear('va a ARCA al CUIL, como consumidor final', r.ok && doc() === 'ARCA_DOC 86 20301234563 5' && r.cliente_cuil === '20301234563' && !('cliente_dni' in r), [r, doc()]);
  chequear('queda en la venta con el nombre', v.datos_extra.cliente_cuil === '20301234563' && v.datos_extra.cliente_nombre_factura === 'Marcela Pérez' && !v.datos_extra.cliente_dni, v.datos_extra);
  n = emitidas(); r = await pedir(p); chequear('repetirla no saca otra', r.ok && r.ya_estaba && emitidas() === n, r);
  for (const [nm, c] of [['con el verificador mal', '20301234561'], ['de una empresa', '30711111118'], ['corto', '2030123456'], ['vacío', '']]) {
    r = await pedir(conCuil(c)); chequear(`CUIL ${nm}: no va a ARCA`, r.ok && doc() === 'ARCA_DOC 99 0 5' && !('cliente_cuil' in r), [r, doc()]);
  }
  p = conCuil('20301234563', { tipo_comprobante: 'factura_a' }); p.cliente.cuit = '20111111112'; r = await pedir(p);
  chequear('con CUIL, la A sigue yendo al CUIT', r.ok && doc() === 'ARCA_DOC 80 20111111112 1' && !('cliente_cuil' in r), [r, doc()]);

  console.log('\n4 · Cuando algo falla');
  v = nueva(); cobrada(v); arca('rechaza'); r = await pedir(pedido(v));
  chequear('ARCA dice que no: queda para reintentar, sin reserva', !r.ok && !r.dudosa && v.datos_extra.para_facturar.intentos === 1 && !v.datos_extra.para_facturar.pedida_en && /10016/.test(v.datos_extra.factura_error), v.datos_extra);
  arca('ok'); r = await pedir(pedido(v)); chequear('y al pedirla de nuevo sale', r.ok && deVenta(v) === 1, r);
  v = nueva(); cobrada(v); arca('caido'); n = emitidas(); r = await pedir(pedido(v));
  chequear('ARCA caído al leer el último número: seguro que no salió', !r.ok && !r.dudosa && emitidas() === n && !v.datos_extra.para_facturar.pedida_en, r);
  arca('sin_respuesta'); v = nueva(); cobrada(v); n = emitidas(); r = await pedir(pedido(v));
  chequear('salió pero no volvió la respuesta: queda en duda', !r.ok && r.dudosa && emitidas() === n + 1 && !!v.datos_extra.para_facturar.pedida_en, r);
  arca('interno'); const vi = nueva(); cobrada(vi); r = await pedir(pedido(vi));
  chequear('error interno de ARCA (501): también queda en duda', r.dudosa && !!vi.datos_extra.para_facturar.pedida_en, r);
  // El servidor del posnet pisa datos_extra mientras ARCA contesta.
  arca('sin_respuesta'); const vp = nueva(); cobrada(vp); const sinReserva = JSON.parse(JSON.stringify(vp.datos_extra)); const enCurso = pedir(pedido(vp));
  while (!vp.datos_extra.para_facturar.pedida_en) await espera(2);
  await espera(15); vp.datos_extra = sinReserva; r = await enCurso;
  chequear('si le pisan la reserva mientras espera a ARCA, la vuelve a dejar', r.dudosa && !!vp.datos_extra.para_facturar.pedida_en, vp.datos_extra);
  n = emitidas() - 1;
  arca('ok'); r = await pedir(pedido(v)); chequear('y no se pide otra sola', !r.ok && r.dudosa && emitidas() === n + 1, r);
  v = nueva(); cobrada(v); n = emitidas(); fallar = (m, p) => m === 'GET' && p.endsWith('ventas_pos'); r = await pedir(pedido(v));
  chequear('la base no contesta: no emite', !r.ok && emitidas() === n, r); fallar = null;
  v = nueva({ medio_pago: 'efectivo', estado_pago: 'confirmado', datos_extra: null }); n = emitidas();
  fallar = (m) => m === 'POST'; r = await pedir(pedido(v)); fallar = null;
  chequear('salió y no se pudo guardar: lo avisa', r.ok && /registro fiscal/.test(r.aviso || ''), r);
  r = await pedir(pedido(v)); chequear('y pedirla de nuevo no saca otra', r.ok && r.ya_estaba && emitidas() === n + 1, r);
  await bajar();

  console.log('\n5 · El reloj: la caja se cerró y el pago entró después');
  ventas = []; facturas = []; arca('ok');
  const sinCobrar = nueva(), tarde = nueva(), efectivo = nueva({ medio_pago: 'efectivo', estado_pago: 'confirmado' }), anulada = nueva({ cancelada: true }),
    duda = nueva({}, { para_facturar: { tipo: 'factura_b', al_cobrar: true, pedida_en: new Date(Date.now() - 600000).toISOString() } }),
    revisada = nueva({ factura_revision: 'emitida_a_mano' }), sinMarca = nueva({ datos_extra: { ep_modo: 'posnet' } }), a = nueva({}, { para_facturar: { tipo: 'factura_a', cliente: { cuit: '20111111112', razon_social: 'Uno SA' }, al_cobrar: true } }),
    gastada = nueva({}, { para_facturar: { tipo: 'factura_b', al_cobrar: true, intentos: 8, ultimo_intento: '2026-01-01' } }),
    manual = nueva({ estado_pago: 'confirmado' }, { posnet: { estado: 'vencido' } });
  await levantar({ FACTURAR_AL_COBRAR: '', FACTURAR_AL_COBRAR_MS: '150' });
  await espera(600);
  chequear('sin cobrar no factura (la cobrada en efectivo sí)', emitidas() === 1 && deVenta(efectivo) === 1 && deVenta(tarde) === 0, { e: emitidas(), log });
  for (const x of [tarde, anulada, duda, revisada, sinMarca, a, gastada]) cobrada(x);
  await espera(900);
  chequear('entró el pago: sale la factura sola, una', deVenta(tarde) === 1 && !!tarde.datos_extra.cae);
  chequear('factura A con los datos del cliente', facturas.find((f) => f.venta_pos_id === a.id)?.cliente_cuit === '20111111112' && a.datos_extra.tipo_comprobante_detalle === 'factura_a');
  for (const [nm, x] of [['sin cobrar', sinCobrar], ['anulada', anulada], ['en duda', duda], ['ya revisada por el dueño', revisada], ['sin la marca', sinMarca], ['con 8 intentos', gastada], ['confirmada a mano con el posnet vencido', manual]])
    chequear(`${nm}: el reloj no la toca`, deVenta(x) === 0, x);
  // El CAE se borró de la venta (otro servicio la pisó): se copia, no se emite.
  n = emitidas(); const { cae, ...sinCae } = tarde.datos_extra; tarde.datos_extra = { ...sinCae, para_facturar: { tipo: 'factura_b', al_cobrar: true } };
  await espera(600);
  chequear('si la venta perdió el CAE, lo copia del registro sin emitir otra', tarde.datos_extra.cae === cae && emitidas() === n);
  await bajar();

  // El servicio se corta después de reservar y antes de saber qué contestó ARCA.
  const corte = nueva({}, { para_facturar: { tipo: 'factura_b', al_cobrar: true, pedida_en: new Date().toISOString(), turno: 'viejo' } }); cobrada(corte);
  await levantar({ FACTURAR_AL_COBRAR: '', FACTURAR_AL_COBRAR_MS: '150' }); await espera(500);
  chequear('se reinició a mitad de camino: no la pide de nuevo sola', deVenta(corte) === 0 && emitidas() === 0);
  arca('rechaza'); const reint = nueva(); cobrada(reint); await espera(700);
  chequear('ARCA la rechaza: espera antes de insistir', reint.datos_extra.para_facturar.intentos === 1, reint.datos_extra);
  reint.datos_extra.para_facturar.ultimo_intento = new Date(Date.now() - 61000).toISOString(); arca('ok'); await espera(500);
  chequear('y al minuto sale', deVenta(reint) === 1, reint.datos_extra);
  await bajar();
  const copia = nueva(); cobrada(copia);
  await levantar({ FACTURAR_AL_COBRAR: '', FACTURAR_AL_COBRAR_MS: '150', RAILWAY_ENVIRONMENT_NAME: 'PRUEBA' }); await espera(500);
  chequear('un entorno de prueba con la misma base no factura solo', deVenta(copia) === 0 && /APAGADO/.test(log), log);
  await bajar();
  await levantar({ FACTURAR_AL_COBRAR: '', FACTURAR_AL_COBRAR_MS: '150', RAILWAY_ENVIRONMENT_NAME: 'production' }); await espera(500);
  chequear('producción sí', deVenta(copia) === 1, log);
  await bajar();

  base.close(); fs.rmSync(MODO, { force: true });
  console.log(fallas ? `\n✗ ${fallas} prueba(s) fallaron` : '\n✓ Todo bien');
  process.exit(fallas ? 1 : 0);
})().catch((e) => { console.error(e, log); process.exit(1); });
