import { Injectable, Logger } from '@nestjs/common';
import * as nodemailer from 'nodemailer';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';

const NOMBRE_PARQUE = 'Parque Regional Municipal Actún-Kan';

type LogosCorreo = { propeten?: Buffer; actun?: Buffer };

@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private transporter: nodemailer.Transporter;
  private logosCache: LogosCorreo | null = null;

  /**
   * Los logos a color de `logos/optimizados`, los mismos que ya copia el
   * Dockerfile para los PDF. Van adjuntos al correo (CID) y no enlazados a la
   * web: así se ven aunque el cliente de correo bloquee imágenes externas.
   */
  private cargarLogos(): LogosCorreo {
    if (this.logosCache) return this.logosCache;

    const base = [
      join(process.cwd(), 'logos', 'optimizados'),
      join(__dirname, '..', '..', '..', 'logos', 'optimizados'),
    ].find((ruta) => existsSync(join(ruta, 'actun.png')));

    if (!base) {
      this.logger.warn(
        'No se encontraron los logos optimizados; el correo saldrá sin ellos.',
      );
      this.logosCache = {};
      return this.logosCache;
    }

    this.logosCache = {
      propeten: readFileSync(join(base, 'Propeten.png')),
      actun: readFileSync(join(base, 'actun.png')),
    };
    return this.logosCache;
  }

  /** ProPetén y Actún-Kan juntos, en el mismo orden que el encabezado de la web. */
  private encabezadoLogos(logos: LogosCorreo): string {
    if (!logos.propeten || !logos.actun) return '';
    return `
        <table role="presentation" align="center" cellpadding="0" cellspacing="0" border="0" style="margin: 0 auto 16px;">
          <tr>
            <td style="padding: 0 12px;"><img src="cid:logo-propeten" alt="ProPetén" width="57" height="64" style="display: block; width: 57px; height: 64px; border: 0;" /></td>
            <td style="width: 1px; background-color: #e2e8f0;"></td>
            <td style="padding: 0 12px;"><img src="cid:logo-actun" alt="${NOMBRE_PARQUE}" width="78" height="64" style="display: block; width: 78px; height: 64px; border: 0;" /></td>
          </tr>
        </table>`;
  }

  private adjuntosLogos(logos: LogosCorreo) {
    if (!logos.propeten || !logos.actun) return [];
    return [
      { filename: 'propeten.png', content: logos.propeten, cid: 'logo-propeten' },
      { filename: 'actun-kan.png', content: logos.actun, cid: 'logo-actun' },
    ];
  }

  constructor() {
    const host = process.env.SMTP_HOST || 'smtp.gmail.com';
    const port = parseInt(process.env.SMTP_PORT || '587', 10);
    const user = process.env.SMTP_USER || '';
    const pass = process.env.SMTP_PASS || '';
    const secure = process.env.SMTP_SECURE === 'true';
    const rejectUnauthorized = process.env.SMTP_REJECT_UNAUTHORIZED === 'true';

    this.transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      auth: user && pass ? { user, pass } : undefined,
      tls: {
        rejectUnauthorized,
      },
    });
  }

  /**
   * Escapa HTML antes de interpolar datos del usuario en el cuerpo del correo:
   * el nombre lo controla quien crea/edita el usuario y el correo sí renderiza HTML.
   */
  private escaparHtml(valor: string): string {
    return String(valor ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async enviarCodigoRestablecimiento(
    correo: string,
    nombre: string,
    codigo: string,
  ) {
    const from = process.env.SMTP_FROM || `"${NOMBRE_PARQUE}" <noreply@aktunkan.com>`;
    const nombreSeguro = this.escaparHtml(nombre);
    const logos = this.cargarLogos();

    const htmlContent = `
      <div style="font-family: Arial, sans-serif; max-width: 500px; margin: 0 auto; padding: 20px; border: 1px solid #e0e0e0; border-radius: 10px;">
        ${this.encabezadoLogos(logos)}
        <h2 style="color: #0f172a; text-align: center; margin: 0 0 4px;">${NOMBRE_PARQUE}</h2>
        <p style="color: #475569; text-align: center; margin: 0 0 20px; font-size: 15px;">Restablecimiento de contraseña</p>
        <p>Hola <strong>${nombreSeguro}</strong>,</p>
        <p>Hemos recibido una solicitud para restablecer la contraseña de su cuenta. Su código de verificación de 6 dígitos es:</p>
        <div style="background-color: #f1f5f9; padding: 15px; text-align: center; border-radius: 8px; font-size: 28px; font-weight: bold; letter-spacing: 5px; color: #0284c7; margin: 20px 0;">
          ${codigo}
        </div>
        <p style="font-size: 13px; color: #64748b;">Este código de verificación expira en <strong>15 minutos</strong>.</p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 20px 0;" />
        <p style="font-size: 11px; color: #94a3b8; text-align: center;">Sistema de Gestión del ${NOMBRE_PARQUE}</p>
      </div>
    `;

    // Sin SMTP, en desarrollo el código va al log para poder probar el flujo.
    // En producción eso sería decirle al usuario «ya le llegó» sin haber enviado
    // nada, así que se lanza igual que cuando el envío falla.
    if (!process.env.SMTP_USER) {
      if (process.env.NODE_ENV !== 'production') {
        this.logger.warn(
          `[MODO DESARROLLO / SIN SMTP CONFIGURADO] Código de verificación para ${correo}: [ ${codigo} ]`,
        );
        return;
      }
      this.logger.error(
        `No hay SMTP configurado: no se pudo enviar el código de verificación a ${correo}.`,
      );
      throw new Error('El envío de correos no está configurado en el servidor.');
    }

    try {
      await this.transporter.sendMail({
        from,
        to: correo,
        subject: `Código de verificación para restablecer contraseña - ${NOMBRE_PARQUE}`,
        html: htmlContent,
        attachments: this.adjuntosLogos(logos),
      });
      this.logger.log(
        `Correo con código de verificación enviado exitosamente a ${correo}`,
      );
    } catch (error) {
      // Antes el fallo se tragaba y la pantalla decía «código enviado»: así pasó
      // desapercibido que Gmail llevaba días rechazando las credenciales.
      this.logger.error(`Error al enviar correo a ${correo}:`, error);
      this.logger.warn(
        `[CÓDIGO DE RESPALDO EN CONSOLA] Código de verificación para ${correo}: [ ${codigo} ]`,
      );
      throw error;
    }
  }

  /**
   * Envía al cliente el enlace para pagar sus entradas con tarjeta.
   *
   * Lanza cuando el envío falla o cuando no hay SMTP configurado: el taquillero
   * está delante del visitante y le va a decir «ya le llegó el correo». Un fallo
   * silencioso lo convierte en una mentira, y el visitante se va del parque
   * esperando un correo que nunca salió.
   */
  async enviarEnlacePago(datos: {
    correo: string;
    nombre?: string | null;
    numeroTicket: string;
    montoTotal: string;
    atraccion?: string | null;
    checkoutUrl: string;
  }): Promise<void> {
    const from = process.env.SMTP_FROM || '"Aktun Kan" <noreply@aktunkan.com>';

    if (!process.env.SMTP_USER) {
      this.logger.error(
        `No hay SMTP configurado: no se pudo enviar el enlace de pago del ticket ${datos.numeroTicket}.`,
      );
      throw new Error(
        'El envío de correos no está configurado en el servidor. Comparta el enlace por otro medio.',
      );
    }

    const nombre = this.escaparHtml(datos.nombre || 'visitante');
    const folio = this.escaparHtml(datos.numeroTicket);
    const monto = this.escaparHtml(datos.montoTotal);
    const atraccion = datos.atraccion
      ? this.escaparHtml(datos.atraccion)
      : null;
    // El enlace lo produce la pasarela y lo guarda el servidor; aun así se escapa
    // antes de meterlo en el HTML, que es donde una comilla rompería el atributo.
    const enlace = this.escaparHtml(datos.checkoutUrl);

    const htmlContent = `
      <div style="font-family: Arial, sans-serif; max-width: 560px; margin: 0 auto; padding: 24px; border: 1px solid #e0e0e0; border-radius: 10px;">
        <h2 style="color: #14532d; text-align: center; margin-top: 0;">Parque Regional Municipal Actún Kan</h2>
        <p>Hola <strong>${nombre}</strong>,</p>
        <p>Gracias por su visita. Para completar la compra de sus entradas, realice el pago con tarjeta en el siguiente enlace seguro:</p>
        <p style="text-align: center; margin: 24px 0;">
          <a href="${enlace}" style="background-color: #2F6B3D; color: #ffffff; padding: 12px 24px; border-radius: 8px; text-decoration: none; font-weight: bold; display: inline-block;">Pagar mis entradas</a>
        </p>
        <table style="width: 100%; font-size: 14px; border-collapse: collapse; margin: 16px 0;">
          <tr><td style="padding: 6px 0; color: #64748b;">Folio</td><td style="padding: 6px 0; text-align: right; font-weight: bold;">${folio}</td></tr>
          ${atraccion ? `<tr><td style="padding: 6px 0; color: #64748b;">Atracción</td><td style="padding: 6px 0; text-align: right;">${atraccion}</td></tr>` : ''}
          <tr><td style="padding: 6px 0; color: #64748b;">Total a pagar</td><td style="padding: 6px 0; text-align: right; font-weight: bold;">${monto}</td></tr>
        </table>
        <p style="font-size: 13px; color: #64748b;">Su código QR de ingreso <strong>permanecerá inactivo</strong> y será rechazado en la garita hasta que la pasarela confirme la transacción. En cuanto el pago se acredite, el pase queda válido automáticamente.</p>
        <p style="font-size: 13px; color: #64748b;">Si el botón no funciona, copie y pegue este enlace en su navegador:<br /><span style="word-break: break-all;">${enlace}</span></p>
        <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 20px 0;" />
        <p style="font-size: 11px; color: #94a3b8; text-align: center;">Este correo se envió desde la taquilla del Parque Regional Municipal Actún Kan. Si usted no solicitó estas entradas, ignórelo.</p>
      </div>
    `;

    try {
      await this.transporter.sendMail({
        from,
        to: datos.correo,
        subject: `Enlace de pago de sus entradas - Actún Kan (${datos.numeroTicket})`,
        html: htmlContent,
      });
      this.logger.log(
        `Enlace de pago del ticket ${datos.numeroTicket} enviado a ${datos.correo}.`,
      );
    } catch (error: any) {
      this.logger.error(
        `Error al enviar el enlace de pago del ticket ${datos.numeroTicket} a ${datos.correo}: ${error?.message}`,
      );
      throw new Error(
        'No se pudo enviar el correo. Verifique la dirección o comparta el enlace por otro medio.',
      );
    }
  }
}
