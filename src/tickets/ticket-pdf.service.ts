import { Injectable, Logger } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import PDFDocument from 'pdfkit';
import * as QRCode from 'qrcode';
import { construirQrDeTicket } from '../common/utils/qr.util';
import { TIPO_TICKET_GUIA } from './tickets.service';

/** Ancho de rollo de 80 mm expresado en puntos PDF (1 pt = 1/72"). */
const ANCHO = 226.8;
const MARGEN = 10;
const CONTENIDO = ANCHO - MARGEN * 2;

/**
 * Todo en negro puro y en negrita. La térmica no tiene grises: los trama, y un
 * texto gris de 6,5 pt salía tan tenue que no se leía. Por la misma razón no
 * hay líneas finas ni punteadas: las que quedan miden 1,5 pt.
 */
const NEGRO = '#000000';
const LINEA = 1.5;

const ALTO_LOGO = 34;
/** «ACTÚN KAN» (17 pt) más el tipo de pase (10,5 pt) debajo. */
const ALTO_TITULO = 33;
/**
 * 84 pt ≈ 30 mm. El QR es de 45 módulos (folio + firma HMAC, corrección M):
 * ~0,66 mm por módulo, unos 5 puntos de una térmica de 203 dpi. Debajo de
 * ~0,5 mm por módulo empiezan a fallar los lectores con papel térmico gastado.
 */
const LADO_QR = 84;
const ALTO_FILA = 17;
const ALTO_LINEA_DETALLE = 14;
const ALTO_CAJA = 30;
/** Insignias de ANULADO y GUÍA SIN CARNET: 20 pt de caja + 6 de aire. */
const ALTO_INSIGNIA = 26;
/**
 * Papel en blanco al final, ~18 mm. La térmica de taquilla corta (o se
 * arranca contra la cuchilla) unos 11 mm antes de lo último impreso: con 3,5 mm
 * de aire el QR salía partido y su resto aparecía al inicio del siguiente pase.
 */
const MARGEN_CORTE = 51;

@Injectable()
export class TicketPdfService {
  private readonly logger = new Logger(TicketPdfService.name);
  private logosCache: { actun?: Buffer; propeten?: Buffer } | null = null;

  /**
   * Los logos se leen de `logos/optimizados`, en su versión de 1 bit
   * (`*-bn.png`): blanco y negro puros, sin grises que la térmica tramaría.
   * shortcut: los `*-bn.png` se hicieron una vez a mano (umbral; en ProPetén
   * además se invierte el fondo verde claro), no los genera
   * `scripts/optimizar-logos.ts`; si cambian los logos hay que rehacerlos.
   * El pase sin conexión usa las mismas imágenes, copiadas en el `public/` del front.
   */
  private cargarLogos() {
    if (this.logosCache) return this.logosCache;

    const posibles = [
      join(process.cwd(), 'logos', 'optimizados'),
      join(__dirname, '..', '..', '..', 'logos', 'optimizados'),
    ];
    const base = posibles.find((ruta) =>
      existsSync(join(ruta, 'actun-bn.png')),
    );

    if (!base) {
      // El pase se emite igual sin logos: es preferible a no poder imprimir.
      this.logger.warn(
        'No se encontraron los logos optimizados; el PDF saldrá sin ellos.',
      );
      this.logosCache = {};
      return this.logosCache;
    }

    this.logosCache = {
      actun: readFileSync(join(base, 'actun-bn.png')),
      propeten: readFileSync(join(base, 'Propeten-bn.png')),
    };
    return this.logosCache;
  }

  private moneda(valor: any): string {
    return `Q${Number(valor).toFixed(2)}`;
  }

  private fechaCorta(fecha: Date): string {
    return new Date(fecha).toISOString().slice(0, 10);
  }

  private linea(doc: any, y: number) {
    doc
      .moveTo(MARGEN, y)
      .lineTo(ANCHO - MARGEN, y)
      .lineWidth(LINEA)
      .stroke(NEGRO);
  }

  /** Etiqueta a la izquierda, valor a la derecha, en una sola línea. */
  private fila(
    doc: any,
    y: number,
    etiqueta: string,
    valor: string,
    fuenteValor = 'Helvetica-Bold',
  ): number {
    doc
      .font('Helvetica-Bold')
      .fontSize(9)
      .fillColor(NEGRO)
      .text(etiqueta.toUpperCase(), MARGEN, y + 2, { lineBreak: false });
    const anchoValor =
      CONTENIDO - doc.widthOfString(etiqueta.toUpperCase()) - 8;

    // Un valor largo («Extranjero · Estados Unidos…») se achica hasta caber en
    // la línea en vez de cortarse: el dato completo importa más que el tamaño.
    let tam = fuenteValor.startsWith('Courier') ? 13 : 11.5;
    doc.font(fuenteValor);
    while (tam > 8 && doc.fontSize(tam).widthOfString(valor) > anchoValor) {
      tam -= 0.5;
    }
    doc.text(valor, ANCHO - MARGEN - anchoValor, y + (11.5 - tam) / 2, {
      width: anchoValor,
      align: 'right',
      lineBreak: false,
      // Sin `height`, pdfkit ignora `lineBreak` y parte en dos líneas lo que no cabe.
      height: tam * 1.2,
      ellipsis: true,
    });

    return y + ALTO_FILA;
  }

  /**
   * Caja del total, con contorno grueso y sin relleno. La etiqueta dice el
   * estado del cobro («Monto pagado», «Pago pendiente»…), así que reemplaza a
   * la antigua caja de monto y a la línea de «Total a pagar», que repetían
   * la misma cifra.
   */
  private caja(
    doc: any,
    y: number,
    etiqueta: string,
    valor: string,
    opciones: { tamValor?: number } = {},
  ): number {
    const alto = ALTO_CAJA;
    doc
      .rect(MARGEN, y, CONTENIDO, alto)
      .lineWidth(LINEA)
      .stroke(NEGRO);

    doc
      .font('Helvetica-Bold')
      .fontSize(9.5)
      .fillColor(NEGRO)
      .text(etiqueta.toUpperCase(), MARGEN + 7, y + 10.5, { lineBreak: false });

    doc
      .font('Helvetica-Bold')
      .fontSize(opciones.tamValor ?? 17)
      .text(valor, MARGEN + 7, y + 7, {
        width: CONTENIDO - 14,
        align: 'right',
        lineBreak: false,
      });

    return y + alto;
  }

  /** Insignia de estado: invertida (fondo negro) si el pase no vale. */
  private insignia(doc: any, y: number, texto: string, invertida: boolean) {
    const alto = ALTO_INSIGNIA - 6;
    if (invertida) {
      // Un relleno negro puro sí imprime limpio; lo que tramaba eran los grises.
      doc.rect(MARGEN, y, CONTENIDO, alto).fill(NEGRO);
    } else {
      doc.rect(MARGEN, y, CONTENIDO, alto).lineWidth(LINEA).stroke(NEGRO);
    }

    doc
      .font('Helvetica-Bold')
      .fontSize(11)
      .fillColor(invertida ? '#FFFFFF' : NEGRO)
      .text(texto, MARGEN, y + 5, {
        width: CONTENIDO,
        align: 'center',
        lineBreak: false,
      });
    doc.fillColor(NEGRO);
  }

  /**
   * Genera el pase de acceso en PDF. La página se dimensiona al contenido, de modo
   * que sirve tanto en impresora térmica de taquilla como en una de oficina.
   */
  async generar(ticket: any): Promise<Buffer> {
    const esGuia = ticket.tipoTicket === TIPO_TICKET_GUIA;
    /**
     * Un pase anulado tiene que verse anulado.
     *
     * Antes no se distinguía en nada de uno válido, y con un cobro con tarjeta
     * salía además rotulado «Monto pagado»: al anular se marcan los pagos como
     * anulados, y la única señal de «pendiente» que miraba este PDF era que
     * existiera un pago pendiente **sin anular**. Anular lo borraba, así que el
     * documento afirmaba que se había cobrado algo que nunca se cobró.
     */
    const anulado = Boolean(ticket.anulado);
    const logos = this.cargarLogos();

    const payloadQr = construirQrDeTicket(ticket);
    const qrPng = await QRCode.toBuffer(payloadQr, {
      type: 'png',
      scale: 8,
      margin: 0,
      errorCorrectionLevel: 'M',
    });

    // Primera pasada: medir el alto real del nombre, que es lo único variable.
    const regla = new PDFDocument({ size: [ANCHO, 1000], margin: 0 });
    regla.font('Helvetica-Bold').fontSize(13);
    const altoNombre = regla.heightOfString(ticket.nombre, {
      width: CONTENIDO,
    });
    regla.end();

    const hayOrigen = Boolean(ticket.origen?.nombre);
    const altoInsignias =
      (esGuia ? ALTO_INSIGNIA : 0) + (anulado ? ALTO_INSIGNIA : 0);

    // Desglose por categoría. El pase de guía no lo lleva: es una sola persona.
    const detalle: Array<{ texto: string; monto: string }> = (
      ticket.visitantePorTickets ?? []
    )
      .filter((v: any) => v.cantidad > 0)
      .map((v: any) => ({
        texto: `${v.cantidad} × ${v.tipoVisitantes?.nombre ?? 'Visitante'}`,
        monto: this.moneda(v.subtotal),
      }));
    const altoDetalle = detalle.length
      ? detalle.length * ALTO_LINEA_DETALLE + 6
      : 0;

    const alto =
      8 +
      ALTO_LOGO +
      4 +
      ALTO_TITULO +
      6 +
      8 +
      altoInsignias +
      ALTO_FILA * 4 +
      (hayOrigen ? ALTO_FILA : 0) +
      13 +
      altoNombre +
      4 +
      8 +
      altoDetalle +
      ALTO_CAJA +
      10 +
      LADO_QR +
      MARGEN_CORTE;

    const doc = new PDFDocument({ size: [ANCHO, alto], margin: 0 });
    const trozos: Buffer[] = [];
    doc.on('data', (t: Buffer) => trozos.push(t));

    const terminado = new Promise<Buffer>((resolve) => {
      doc.on('end', () => resolve(Buffer.concat(trozos)));
    });

    doc.rect(0, 0, ANCHO, alto).fill('#FFFFFF');

    let y = 8;

    // --- Encabezado: logos juntos y centrados, debajo el nombre del parque ---
    if (logos.propeten && logos.actun) {
      const anchoPro = ALTO_LOGO * (124 / 140);
      const anchoAct = ALTO_LOGO * (170 / 140);
      const separacion = 8;
      const inicio = (ANCHO - (anchoPro + separacion + anchoAct)) / 2;
      doc.image(logos.propeten, inicio, y, { height: ALTO_LOGO });
      doc.image(logos.actun, inicio + anchoPro + separacion, y, {
        height: ALTO_LOGO,
      });
    }
    y += ALTO_LOGO + 4;

    doc
      .font('Helvetica-Bold')
      .fontSize(17)
      .fillColor(NEGRO)
      .text('ACTÚN KAN', 0, y, {
        width: ANCHO,
        align: 'center',
        lineBreak: false,
      });
    doc
      .fontSize(10.5)
      .text(esGuia ? 'PASE DE GUÍA' : 'PASE DE ACCESO', 0, y + 20, {
        width: ANCHO,
        align: 'center',
        lineBreak: false,
      });
    y += ALTO_TITULO + 6;

    this.linea(doc, y);
    y += 8;

    // Los estados van arriba: si el pase no sirve, es lo primero que se ve.
    if (anulado) {
      this.insignia(doc, y, 'ANULADO · NO VÁLIDO', true);
      y += ALTO_INSIGNIA;
    }
    // El pase de guía se cobra aparte del grupo: conviene que se lea sin ambigüedad.
    if (esGuia) {
      this.insignia(doc, y, 'GUÍA SIN CARNET', false);
      y += ALTO_INSIGNIA;
    }

    // --- Datos del ticket ---
    y = this.fila(doc, y, 'No. Ticket', ticket.numeroTicket, 'Courier-Bold');
    y = this.fila(
      doc,
      y,
      'Atracción',
      (ticket.atraccion?.nombre ?? '-').toUpperCase(),
    );

    doc
      .font('Helvetica-Bold')
      .fontSize(9)
      .text(esGuia ? 'GUÍA' : 'TITULAR / GRUPO', MARGEN, y + 2, {
        lineBreak: false,
      });
    y += 13;
    doc.fontSize(13).text(ticket.nombre, MARGEN, y, { width: CONTENIDO });
    y += altoNombre + 4;

    y = this.fila(doc, y, 'Fecha', this.fechaCorta(ticket.fechaCreacion));
    y = this.fila(
      doc,
      y,
      'Personas',
      esGuia ? '1 Guía' : `${ticket.cantidadPersonas} Pax`,
    );
    if (hayOrigen) {
      // Origen y país en una línea: «Extranjero · Angola».
      y = this.fila(
        doc,
        y,
        'Origen',
        [ticket.origen.nombre, ticket.pais?.nombre].filter(Boolean).join(' · '),
      );
    }

    y += 2;
    this.linea(doc, y);
    y += 6;

    // --- Desglose por categoría de visitante ---
    if (detalle.length) {
      const anchoMonto = 52;
      const anchoTexto = CONTENIDO - anchoMonto - 6;

      for (const linea of detalle) {
        doc
          .font('Helvetica-Bold')
          .fontSize(10.5)
          .text(linea.texto, MARGEN, y, {
            width: anchoTexto,
            lineBreak: false,
            ellipsis: true,
          });
        doc.text(linea.monto, MARGEN + anchoTexto + 6, y, {
          width: anchoMonto,
          align: 'right',
          lineBreak: false,
        });
        y += ALTO_LINEA_DETALLE;
      }
      y += 6;
    }

    let pagos: any[] = [];
    if (Array.isArray(ticket.ticketPagos)) {
      pagos = ticket.ticketPagos;
    } else if (ticket.ticketPagos?.create) {
      pagos = Array.isArray(ticket.ticketPagos.create)
        ? ticket.ticketPagos.create
        : [ticket.ticketPagos.create];
    } else if (ticket.ticketPagos && typeof ticket.ticketPagos === 'object') {
      pagos = [ticket.ticketPagos];
    }

    const tienePagoPendiente =
      ticket.estadoPago === 'Pago pendiente' ||
      ticket.estadoPago === 'PENDIENTE' ||
      pagos.some(
        (p: any) =>
          !p.anulado &&
          (p.estadoPago === 'PENDIENTE' || p.estadoPago === 'Pago pendiente'),
      );

    /*
     * Un cobro que se cayó: cancelado o fallido, que es lo que escribe el webhook
     * ante un `intent.failed`. Sin esta distinción, «no pendiente» se leía como
     * «pagado» y el pase se imprimía diciendo «Monto pagado» sobre un cobro que
     * nunca entró.
     */
    const tienePagoNoConfirmado = pagos.some(
      (p: any) =>
        !p.anulado &&
        p.estadoPago !== 'PAGADO' &&
        p.estadoPago !== 'PENDIENTE' &&
        p.estadoPago !== 'Pago pendiente',
    );

    /*
     * En un ticket anulado no se puede deducir si se cobró: al anularlo se
     * marcan sus pagos como anulados, y con eso desaparece la única señal que
     * distinguía «pendiente» de «pagado». Se dice lo único que consta.
     */
    const etiquetaMonto = anulado
      ? 'Ticket anulado'
      : tienePagoPendiente
        ? 'Pago pendiente'
        : tienePagoNoConfirmado
          ? 'Pago no confirmado'
          : 'Monto pagado';
    y = this.caja(doc, y, etiquetaMonto, this.moneda(ticket.montoTotal), {});
    y += 10;

    /*
     * QR centrado y sin texto. El de un pase anulado se deja impreso a
     * propósito: escanearlo en la garita tiene que dar el rechazo explícito en
     * vez de «ticket no encontrado».
     */
    doc.image(qrPng, (ANCHO - LADO_QR) / 2, y, {
      width: LADO_QR,
      height: LADO_QR,
    });

    doc.end();
    return terminado;
  }
}
