/**
 * ==============================================================================
 * LOA INVOICE ENGINE - ENDPOINT DE EVENTOS (DISPARADOR UNICO POR WEBHOOK)
 * ==============================================================================
 * Servidor HTTP minimo (node:http, cero dependencias) que recibe UN evento de
 * compra y publica ESA factura. Reemplaza al barrido: no recorre la base.
 *
 * RUTAS:
 *   GET  /salud            -> verificacion de vida (para el CRM o el cron).
 *   POST /evento/compra    -> evento de venta efectuada (requiere token).
 *
 * SEGURIDAD:
 *   - Token compartido en el header `x-loa-token` (o `?token=`).
 *     Se configura con INVOICE_WEBHOOK_TOKEN. Sin token, el endpoint NO existe
 *     funcionalmente: responde 401 y no procesa nada.
 *   - Limite de tamaño del payload (evita que un cuerpo enorme tumbe el proceso).
 *   - NUNCA se registra el payload completo en la auditoria (puede traer datos
 *     personales): solo el resultado.
 *
 * CODIGOS DE RESPUESTA (pensados para que el CRM reintente bien):
 *   200 -> la factura se publico (o ya estaba publicada: idempotente).
 *   422 -> el evento no permite publicar todavia (orden/contacto faltante).
 *   503 -> fallo temporal de GHL/vTiger: REINTENTAR tiene sentido.
 *   401 -> token invalido.  400 -> JSON invalido.  413 -> payload grande.
 * ==============================================================================
 */

import http from 'node:http';
import fs from 'node:fs';
import { recordAuditEvent } from './core/audit.js';
import { resolverDestinoFactura, guardarEnlaceFactura } from './core/short_links.js';
import { configFactura } from './config.js';
import { crearClienteSesionWeb, getVtigerWebConfigStatus } from './connectors/vtiger_web_session.js';
import { crearClienteVtiger } from './connectors/vtiger_webservice.js';
import { subirPdfAMediaLibrary } from './connectors/ghl_media.js';
import { nombreArchivoFactura } from './core/invoice_bridge.js';

const LIMITE_BYTES = 64 * 1024;

/** Motivos que ameritan que el emisor reintente (503) o no (200/422). */
const EXITO = new Set(['PUBLICADA']);
const FALLO_TEMPORAL = new Set(['MEDIA_NO_DISPONIBLE', 'ESCRITURA_FALLIDA', 'PDF_NO_DISPONIBLE', 'PDF_NO_OFICIAL', 'DEPS_INCOMPLETAS']);
const OMISION_DEFINITIVA = new Set(['YA_PUBLICADA', 'DESACTIVADO']);

/** Traduce el resultado del caso de uso a un codigo HTTP. */
export function codigoHttpParaResultado(motivo = '') {
  if (EXITO.has(motivo)) return 200;                // publicada: exito
  if (OMISION_DEFINITIVA.has(motivo)) return 200;   // idempotente: no reintentar
  if (FALLO_TEMPORAL.has(motivo)) return 503;       // reintentar sirve
  return 422;                                        // datos incompletos
}

/**
 * Crea el servidor de eventos.
 * @param {object}   args
 * @param {Function} args.atender  (payload) => resultado de atenderEventoCompra
 * @param {string}   args.token    Token compartido obligatorio.
 * @param {string}   [args.rutaLinks]
 * @param {string}   [args.rutaPipeline]
 */
export function crearServidorEventos({ atender, token, rutaLinks = 'data/links.json', rutaPipeline = 'data/pipeline.jsonl' } = {}) {
  if (typeof atender !== 'function') throw new TypeError('crearServidorEventos requiere atender(payload).');

  let clienteWebCache = null;
  let clienteVtigerCache = null;
  const recuperacionesEnVuelo = new Map();

  async function recuperarEnlaceDesdeVtiger(numeroOrden) {
    const limpio = String(numeroOrden || '').trim().toUpperCase();
    if (!/^S-\d+$/i.test(limpio)) return null;

    const cfg = configFactura();
    if (!cfg.vtiger.url || !cfg.vtiger.username || !cfg.vtiger.accessKey || !cfg.vtiger.webUsername || !cfg.vtiger.webPassword || !cfg.ghl.apiKeyCentral || !cfg.ghl.locationIdCentral) {
      return null;
    }

    if (recuperacionesEnVuelo.has(limpio)) return recuperacionesEnVuelo.get(limpio);

    const promesa = (async () => {
      try {
        if (!clienteVtigerCache) clienteVtigerCache = crearClienteVtiger(cfg.vtiger);
        if (!clienteWebCache) clienteWebCache = crearClienteSesionWeb();

        const filas = await clienteVtigerCache.consultar(
          `SELECT id, salesorder_no, subject, hdnGrandTotal, cf_882 FROM SalesOrder WHERE salesorder_no = '${limpio}' LIMIT 1`
        );
        if (!Array.isArray(filas) || !filas.length) return null;
        const o = filas[0];
        const esVenta = String(o.subject || '').trim().toUpperCase() === 'VENTA';
        const totalOk = Number(o.hdnGrandTotal || 0) > (cfg.escaneo?.montoMinimo ?? 1);
        const estadoOk = /VERIFICADA|ENVIADA/i.test(String(o.cf_882 || ''));
        if (!esVenta || !totalOk || !estadoOk) return null;

        const pdf = await clienteWebCache.descargarDocumentoOficial({
          record: String(o.id),
          modulo: 'SalesOrder',
          templateId: cfg.pdf.templateId || '1'
        });
        if (!pdf.ok || !pdf.buf) return null;

        const subida = await subirPdfAMediaLibrary({
          locationId: cfg.ghl.locationIdCentral,
          nombreArchivo: nombreArchivoFactura(limpio),
          contenido: pdf.buf,
          apiKey: cfg.ghl.apiKeyCentral
        });
        if (!subida.ok || !subida.url) return null;

        guardarEnlaceFactura({ numeroOrden: limpio, urlDestino: subida.url, ruta: rutaLinks });
        recordAuditEvent({
          type: 'INVOICE_ENLACE_AUTORECOVERED',
          severity: 'info',
          vTigerId: String(o.id),
          message: `Enlace ${limpio} recuperado automaticamente desde QuotingTool (${pdf.bytes} bytes).`
        });
        return subida.url;
      } catch {
        return null;
      } finally {
        recuperacionesEnVuelo.delete(limpio);
      }
    })();

    recuperacionesEnVuelo.set(limpio, promesa);
    return promesa;
  }

  return http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://localhost');
    const responder = (code, obj) => {
      const cuerpo = JSON.stringify(obj);
      res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(cuerpo) });
      res.end(cuerpo);
    };

    // ---------------------------------------------------------------- SALUD
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname === '/salud') {
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        return res.end();
      }
      return responder(200, {
        ok: true,
        servicio: 'loa-invoice-engine',
        // Trazabilidad commit↔deploy: Render inyecta estas variables.
        commit: process.env.RENDER_GIT_COMMIT || null,
        branch: process.env.RENDER_GIT_BRANCH || null,
        ts: new Date().toISOString()
      });
    }

    // ------------------------------------------------- EVENTO DE COMPRA
    if (req.method === 'POST' && url.pathname === '/evento/compra') {
      const recibido = String(req.headers['x-loa-token'] || url.searchParams.get('token') || '');
      if (!token || recibido !== token) {
        recordAuditEvent({ type: 'INVOICE_WEBHOOK_RECHAZADO', severity: 'warn', message: 'Evento rechazado: token ausente o invalido.' });
        return responder(401, { ok: false, motivo: 'NO_AUTORIZADO' });
      }

      const trozos = [];
      let bytes = 0;
      let abortado = false;

      req.on('data', c => {
        if (abortado) return;
        bytes += c.length;
        if (bytes > LIMITE_BYTES) {
          abortado = true;
          responder(413, { ok: false, motivo: 'PAYLOAD_DEMASIADO_GRANDE' });
          req.destroy();
          return;
        }
        trozos.push(c);
      });

      req.on('end', async () => {
        if (abortado) return;
        let payload;
        try {
          payload = JSON.parse(Buffer.concat(trozos).toString('utf8') || '{}');
        } catch {
          return responder(400, { ok: false, motivo: 'JSON_INVALIDO' });
        }

        try {
          const r = await atender(payload);
          return responder(codigoHttpParaResultado(r?.motivo), {
            ok: Boolean(r?.ok),
            motivo: r?.motivo || 'SIN_RESULTADO',
            numeroOrden: r?.orden?.numeroOrden || null,
            url: r?.resultado?.url || null,
            detalle: r?.detalle || null
          });
        } catch (e) {
          recordAuditEvent({ type: 'INVOICE_WEBHOOK_ERROR', severity: 'error', message: `Error atendiendo el evento: ${e.message}` });
          return responder(500, { ok: false, motivo: 'ERROR_INTERNO' });
        }
      });

      req.on('error', () => { if (!abortado) responder(400, { ok: false, motivo: 'ERROR_DE_LECTURA' }); });
      return;
    }

    // ---------------------------------------------------------- DIAGNOSTICO
    // Protegido con el mismo token. No expone secretos: solo la cola del PIT y
    // el resultado real de una llamada a GHL (asi se distingue "token invalido"
    // de "contacto inexistente").
    if (req.method === 'GET' && url.pathname === '/diagnostico') {
      const recibido = String(req.headers['x-loa-token'] || url.searchParams.get('token') || '');
      if (!token || recibido !== token) {
        return responder(401, { ok: false, motivo: 'NO_AUTORIZADO' });
      }

      (async () => {
        const cfg = configFactura();
        const clave = String(cfg.ghl.apiKeyCentral || '');
        const salida = {
          ok: true,
          commit: process.env.RENDER_GIT_COMMIT || null,
          branch: process.env.RENDER_GIT_BRANCH || null,
          config: {
            pdfEnabled: cfg.habilitado,
            trigger: cfg.webhook.trigger,
            intervalMin: cfg.escaneo.intervaloMinutos,
            sede: cfg.escaneo.sede,
            fechaMinima: cfg.escaneo.fechaMinima,
            estados: cfg.escaneo.triggerStatus,
            linksPath: cfg.marca.linksPath
          },
          ghl: {
            host: (() => { try { return new URL(cfg.ghl.baseUrl).host; } catch { return cfg.ghl.baseUrl; } })(),
            configured: Boolean(clave && cfg.ghl.locationIdCentral),
            apiKeyTail: clave ? clave.slice(-4) : null,
            apiKeyLength: clave.length,
            ping: null
          },
          vtiger: { ...getVtigerWebConfigStatus(), webUsername: cfg.vtiger.webUsername || null, webPasswordTail: cfg.vtiger.webPassword ? cfg.vtiger.webPassword.slice(-4) : null, login: null },
          ts: new Date().toISOString()
        };

        try {
          const r = await fetch(
            `${cfg.ghl.baseUrl}/contacts/?locationId=${encodeURIComponent(cfg.ghl.locationIdCentral)}&limit=1`,
            {
              headers: { Authorization: `Bearer ${clave}`, Version: '2021-07-28', Accept: 'application/json' },
              signal: AbortSignal.timeout(8000)
            }
          );
          salida.ghl.ping = { status: r.status, ok: r.ok };
        } catch (e) {
          salida.ghl.ping = { status: 0, ok: false, error: String(e.message).slice(0, 140) };
        }

        // Prueba de sesion web de vTiger (sin descargar PDF): valida que el login
        // funcione, que es lo que falla cuando el PDF oficial "no se puede descargar".
        try {
          const ws = crearClienteSesionWeb();
          await ws.asegurarSesion();
          salida.vtiger.login = { ok: true };
        } catch (e) {
          salida.vtiger.login = { ok: false, error: String(e.message).slice(0, 140) };
        }

        responder(200, salida);
      })();

      return;
    }


    // ------------------------------------ LECTURA DE ENLACES (API, protegida)
    if (req.method === 'GET' && url.pathname === '/enlaces') {
      const recibido = String(req.headers['x-loa-token'] || url.searchParams.get('token') || '');
      if (!token || recibido !== token) {
        return responder(401, { ok: false, motivo: 'NO_AUTORIZADO' });
      }
      try {
        const mapa = JSON.parse(fs.readFileSync(rutaLinks, 'utf8') || '{}');
        return responder(200, { ok: true, total: Object.keys(mapa).length, enlaces: mapa, ts: new Date().toISOString() });
      } catch (e) {
        return responder(500, { ok: false, motivo: String(e.message) });
      }
    }

    // ------------------------------------ REMEDIAR ENLACE CON PDFMAKER ORIGINAL
    // Descarga el PDF original de PDFMaker en vTiger (solo lectura), lo sube a
    // la Media Library de GHL y actualiza el destino en `rutaLinks`. No envia SMS.
    if (req.method === 'POST' && url.pathname === '/enlace/remediar') {
      const recibido = String(req.headers['x-loa-token'] || url.searchParams.get('token') || '');
      if (!token || recibido !== token) {
        return responder(401, { ok: false, motivo: 'NO_AUTORIZADO' });
      }

      const trozos = [];
      req.on('data', c => trozos.push(c));
      req.on('end', async () => {
        try {
          const body = JSON.parse(Buffer.concat(trozos).toString('utf8') || '{}');
          const numeroOrden = String(body.numeroOrden || '').trim().toUpperCase().replace(/[^A-Za-z0-9\-]/g, '');
          if (!numeroOrden) {
            return responder(400, { ok: false, motivo: 'SIN_NUMERO_ORDEN' });
          }

          const cfg = configFactura();
          if (!clienteVtigerCache) clienteVtigerCache = crearClienteVtiger(cfg.vtiger);
          if (!clienteWebCache) clienteWebCache = crearClienteSesionWeb();

          const filas = await clienteVtigerCache.consultar(
            `SELECT id, salesorder_no FROM SalesOrder WHERE salesorder_no = '${numeroOrden}' LIMIT 1`
          );
          if (!Array.isArray(filas) || !filas.length) {
            return responder(404, { ok: false, numeroOrden, motivo: 'ORDEN_NO_ENCONTRADA' });
          }

          const pdf = await clienteWebCache.descargarDocumentoOficial({
            record: String(filas[0].id),
            modulo: 'SalesOrder',
            templateId: cfg.pdf.templateId || '1'
          });
          if (!pdf.ok || !pdf.buf) {
            return responder(503, { ok: false, numeroOrden, motivo: pdf.motivo || 'QUOTINGTOOL_FALLIDO', detalle: pdf.detalle || null });
          }

          const subida = await subirPdfAMediaLibrary({
            locationId: cfg.ghl.locationIdCentral,
            nombreArchivo: nombreArchivoFactura(numeroOrden),
            contenido: pdf.buf,
            apiKey: cfg.ghl.apiKeyCentral
          });
          if (!subida.ok || !subida.url) {
            return responder(503, { ok: false, numeroOrden, motivo: subida.motivo || 'SUBIDA_FALLIDA', detalle: subida.detalle || null });
          }

          guardarEnlaceFactura({ numeroOrden, urlDestino: subida.url, ruta: rutaLinks });
          recordAuditEvent({
            type: 'INVOICE_PDF_REMEDIADO_PDFMAKER',
            severity: 'info',
            vTigerId: String(filas[0].id),
            message: `Enlace ${numeroOrden} actualizado al Invoice original de PDFMaker (${pdf.bytes} bytes).`
          });

          return responder(200, { ok: true, numeroOrden, urlDestino: subida.url, bytes: pdf.bytes, fileId: subida.fileId || null });
        } catch (e) {
          return responder(500, { ok: false, motivo: 'ERROR_INTERNO', detalle: e.message });
        }
      });
      return;
    }

    // ------------------------------------ REGISTRO DE ENLACE EN VIVO (API)
    if (req.method === 'POST' && url.pathname === '/enlace/registrar') {
      const recibido = String(req.headers['x-loa-token'] || url.searchParams.get('token') || '');
      if (!token || recibido !== token) {
        return responder(401, { ok: false, motivo: 'NO_AUTORIZADO' });
      }

      const trozos = [];
      req.on('data', c => trozos.push(c));
      req.on('end', () => {
        try {
          const body = JSON.parse(Buffer.concat(trozos).toString('utf8') || '{}');
          const { numeroOrden, urlDestino, codigo } = body;
          if (!numeroOrden || !urlDestino) {
            return responder(400, { ok: false, motivo: 'DATOS_INCOMPLETOS' });
          }
          const resGuardar = guardarEnlaceFactura({ numeroOrden, urlDestino, codigo, ruta: rutaLinks });
          return responder(200, { ok: true, guardado: resGuardar });
        } catch (e) {
          return responder(500, { ok: false, motivo: e.message });
        }
      });
      return;
    }

    // ------------------------------------ REDIRECCION DE FACTURAS (MARCA)
    if ((req.method === 'GET' || req.method === 'HEAD') && url.pathname !== '/salud') {
      const rutaLimpia = url.pathname.replace(/^\/+/, '').replace(/^f\//i, '').trim();
      if (!rutaLimpia) {
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
          return res.end();
        }
        return responder(200, { ok: true, servicio: 'loa-invoice-engine', mensaje: 'Portal de facturacion' });
      }

      const redirigir = (destino) => {
        try {
          recordAuditEvent({
            type: 'INVOICE_PDF_VISUALIZADO',
            severity: 'info',
            message: `Cliente accedio al enlace de la factura: ${rutaLimpia}`
          });
        } catch {}

        res.writeHead(302, {
          Location: destino,
          'Cache-Control': 'no-cache, no-store, must-revalidate'
        });
        return res.end();
      };

      const destinoUrl = resolverDestinoFactura(rutaLimpia, { rutaLinks, rutaPipeline });
      if (destinoUrl) return redirigir(destinoUrl);

      // Auto-recuperacion ante disco efimero: si la orden existe y esta
      // verificada en vTiger, descarga el PDF original de QuotingTool al vuelo.
      if (req.method === 'GET' && /^S-\d+$/i.test(rutaLimpia)) {
        recuperarEnlaceDesdeVtiger(rutaLimpia).then((recuperado) => {
          if (recuperado) return redirigir(recuperado);
          res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
          res.end(`
        <!DOCTYPE html>
        <html>
        <head><title>Factura no encontrada</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body style="font-family: sans-serif; text-align: center; padding: 40px; color: #333;">
          <h2>Laboratorios Naturales</h2>
          <p>La factura solicitada (<strong>${rutaLimpia}</strong>) no se encuentra disponible o esta siendo procesada.</p>
          <p style="color: #888; font-size: 14px;">Si necesitas asistencia, comunicate con nuestro equipo de atencion.</p>
        </body>
        </html>
      `);
        });
        return;
      }

      res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' });
      if (req.method === 'HEAD') return res.end();
      return res.end(`
        <!DOCTYPE html>
        <html>
        <head><title>Factura no encontrada</title><meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body style="font-family: sans-serif; text-align: center; padding: 40px; color: #333;">
          <h2>Laboratorios Naturales</h2>
          <p>La factura solicitada (<strong>${rutaLimpia}</strong>) no se encuentra disponible o esta siendo procesada.</p>
          <p style="color: #888; font-size: 14px;">Si necesitas asistencia, comunicate con nuestro equipo de atencion.</p>
        </body>
        </html>
      `);
    }

    return responder(404, { ok: false, motivo: 'RUTA_DESCONOCIDA' });
  });
}

/**
 * Levanta el servidor y devuelve la URL real (puerto efectivo si se pidio 0).
 */
export function iniciarServidorEventos({ puerto = 3100, host = '0.0.0.0', atender, token, rutaLinks, rutaPipeline } = {}) {
  const server = crearServidorEventos({ atender, token, rutaLinks, rutaPipeline });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(puerto, host, () => {
      const dir = server.address();
      resolve({ server, puerto: dir.port, url: `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${dir.port}` });
    });
  });
}
