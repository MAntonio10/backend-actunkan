import { Injectable, Logger } from '@nestjs/common';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import PDFDocument from 'pdfkit';

/** Mismo ancho de rollo que el pase de acceso: 80 mm. */
const ANCHO = 226.8;
const MARGEN = 10;
const CONTENIDO = ANCHO - MARGEN * 2;

/**
 * Mismo estilo térmico que el pase de acceso (`TicketPdfService`): negro puro,
 * todo en negrita y líneas de 1,5 pt. La térmica trama los grises y borra las
 * líneas finas, así que no hay ni lo uno ni lo otro.
 */
const NEGRO = '#000000';
const LINEA = 1.5;

const ALTO_LOGO = 34;
/** «ACTÚN KAN» (17 pt) más «RECIBO DE DONACIÓN» (10,5 pt) debajo. */
const ALTO_TITULO = 33;
const ALTO_FILA = 17;
const ALTO_CAJA = 30;
/** Insignia de ANULADO: 20 pt de caja + 6 de aire. */
const ALTO_INSIGNIA = 26;
/**
 * Papel en blanco al final, ~18 mm. La térmica de taquilla corta (o se
 * arranca contra la cuchilla) unos 11 mm antes de lo último impreso: con 3,5 mm
 * de aire el QR salía partido y su resto aparecía al inicio del siguiente pase.
 */
const MARGEN_CORTE = 51;

@Injectable()
export class DonacionPdfService {
  private readonly logger = new Logger(DonacionPdfService.name);
  private logosCache: { actun?: Buffer; propeten?: Buffer } | null = null;

  /** Los mismos logos de 1 bit (`*-bn.png`) que el pase de acceso. */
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
      this.logger.warn(
        'No se encontraron los logos optimizados; el recibo saldrá sin ellos.',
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

    // Un valor largo (el nombre de quien recibió) se achica hasta caber.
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
   * Recibo **no contable** de donación. No tiene validez fiscal, y así lo declara
   * de forma visible: es lo que diferencia este documento de una factura.
   */
  async generar(donacion: any): Promise<Buffer> {
    const logos = this.cargarLogos();
    const anulado = Boolean(donacion.anulado);
    const donante = donacion.nombreDonante || 'Donante anónimo';
    const aviso =
      'Este recibo no tiene validez fiscal ni sustituye a una factura.';

    // Primera pasada: donante, observaciones y aviso son lo de alto variable.
    const regla = new PDFDocument({ size: [ANCHO, 1000], margin: 0 });
    regla.font('Helvetica-Bold').fontSize(13);
    const altoDonante = regla.heightOfString(donante, { width: CONTENIDO });
    regla.fontSize(10.5);
    const altoObs = donacion.observaciones
      ? 13 +
        regla.heightOfString(donacion.observaciones, { width: CONTENIDO }) +
        4
      : 0;
    regla.fontSize(9);
    const altoAviso = regla.heightOfString(aviso, { width: CONTENIDO });
    regla.end();

    const alto =
      8 +
      ALTO_LOGO +
      4 +
      ALTO_TITULO +
      6 +
      8 +
      (anulado ? ALTO_INSIGNIA : 0) +
      ALTO_FILA * 2 +
      13 +
      altoDonante +
      4 +
      ALTO_FILA * 2 +
      altoObs +
      2 +
      8 +
      ALTO_CAJA +
      10 +
      14 +
      altoAviso +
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
    doc.fontSize(10.5).text('RECIBO DE DONACIÓN', 0, y + 20, {
      width: ANCHO,
      align: 'center',
      lineBreak: false,
    });
    y += ALTO_TITULO + 6;

    this.linea(doc, y);
    y += 8;

    // Si el recibo no vale, es lo primero que se ve. Un relleno negro puro sí
    // imprime limpio en la térmica.
    if (anulado) {
      doc.rect(MARGEN, y, CONTENIDO, ALTO_INSIGNIA - 6).fill(NEGRO);
      doc
        .font('Helvetica-Bold')
        .fontSize(11)
        .fillColor('#FFFFFF')
        .text('ANULADO · NO VÁLIDO', MARGEN, y + 5, {
          width: CONTENIDO,
          align: 'center',
          lineBreak: false,
        });
      doc.fillColor(NEGRO);
      y += ALTO_INSIGNIA;
    }

    // --- Datos del recibo ---
    y = this.fila(doc, y, 'No. Recibo', donacion.numeroRecibo, 'Courier-Bold');
    y = this.fila(doc, y, 'Forma de pago', 'EFECTIVO');

    doc
      .font('Helvetica-Bold')
      .fontSize(9)
      .text('DONANTE', MARGEN, y + 2, { lineBreak: false });
    y += 13;
    doc.fontSize(13).text(donante, MARGEN, y, { width: CONTENIDO });
    y += altoDonante + 4;

    y = this.fila(doc, y, 'Fecha', this.fechaCorta(donacion.fechaCreacion));
    y = this.fila(doc, y, 'Recibió', donacion.usuario?.nombre ?? '-');

    if (donacion.observaciones) {
      doc
        .font('Helvetica-Bold')
        .fontSize(9)
        .text('OBSERVACIONES', MARGEN, y + 2, { lineBreak: false });
      doc
        .fontSize(10.5)
        .text(donacion.observaciones, MARGEN, y + 13, { width: CONTENIDO });
      y += altoObs;
    }

    y += 2;
    this.linea(doc, y);
    y += 8;

    // --- Monto: caja con contorno grueso, sin relleno ---
    doc.rect(MARGEN, y, CONTENIDO, ALTO_CAJA).lineWidth(LINEA).stroke(NEGRO);
    doc
      .font('Helvetica-Bold')
      .fontSize(9.5)
      .text(
        anulado ? 'RECIBO ANULADO' : 'MONTO DONADO',
        MARGEN + 7,
        y + 10.5,
        { lineBreak: false },
      );
    doc.fontSize(17).text(this.moneda(donacion.monto), MARGEN + 7, y + 7, {
      width: CONTENIDO - 14,
      align: 'right',
      lineBreak: false,
    });
    y += ALTO_CAJA + 10;

    // Lo que distingue este documento de una factura: debe leerse sin ambigüedad.
    doc.fontSize(10.5).text('DOCUMENTO NO CONTABLE', 0, y, {
      width: ANCHO,
      align: 'center',
      lineBreak: false,
    });
    doc
      .fontSize(9)
      .text(aviso, MARGEN, y + 14, { width: CONTENIDO, align: 'center' });

    doc.end();
    return terminado;
  }
}
