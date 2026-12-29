// ARCA de mentira para las pruebas: reemplaza @afipsdk/afip.js antes de que
// server.js lo cargue, así ninguna prueba emite un comprobante de verdad. Anota cada comprobante pedido en el log, así la
// prueba sabe si se llegó a llamar a ARCA o no.
const Module = require('module');
const path = require('path');
const cargar = Module._load;
let numero = 100;
// La prueba elige cómo contesta ARCA escribiendo una palabra en este archivo:
// ok (o nada), rechaza, interno, caido, sin_respuesta.
const modo = () => { try { return require('fs').readFileSync(process.env.ARCA_FALSO_MODO, 'utf8').trim(); } catch (e) { return 'ok'; } };
Module._load = function (pedido, padre, esPrincipal) {
  if (pedido === '@afipsdk/afip.js') {
    return class AfipFalso {
      constructor(opciones) {
        this.options = { ...opciones, production: false };
        this.ElectronicBilling = {
          getLastVoucher: async () => {
            if (modo() === 'caido') throw Object.assign(new Error('timeout of 30000ms exceeded'));
            return numero;
          },
          createVoucher: async (datos) => {
            const m = modo();
            await new Promise((ok) => setTimeout(ok, 40));
            // Los rechazos salen del SDK de verdad, con su clase de error.
            if (m === 'rechaza' || m === 'interno') {
              const Real = cargar.call(Module, path.join(path.dirname(require.resolve('@afipsdk/afip.js/package.json')), 'src/Class/ElectronicBilling.js'), null, false);
              const Err = m === 'rechaza' ? { Code: 10016, Msg: 'El numero o fecha del comprobante no se corresponde' } : { Code: 501, Msg: 'Error interno de base de datos' };
              await Real.prototype._checkErrors.call({}, 'FECAESolicitar', { FECAESolicitarResult: { Errors: { Err: [Err] } } });
            }
            numero = datos.CbteDesde;
            console.log('ARCA_EMITIO ' + JSON.stringify({ PtoVta: datos.PtoVta, CbteTipo: datos.CbteTipo, ImpTotal: datos.ImpTotal }));
            console.log('ARCA_DOC ' + datos.DocTipo + ' ' + datos.DocNro + ' ' + datos.CondicionIVAReceptorId);
            // La factura salió, pero la respuesta no llegó.
            if (m === 'sin_respuesta') throw new Error('timeout of 30000ms exceeded');
            return { CAE: '761234567890' + numero, CAEFchVto: '2026-10-22' };
          },
          getServerStatus: async () => ({ AppServer: 'OK', DbServer: 'OK', AuthServer: 'OK' }),
        };
      }
    };
  }
  return cargar.apply(this, arguments);
};
