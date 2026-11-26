import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { BitacoraService } from '../bitacora/bitacora.service';
import { CajasService } from '../cajas/cajas.service';
import { EjecutorInfo } from '../common/utils/ejecutor.util';
import {
  construirRespuestaPaginada,
  resolverPaginacion,
} from '../common/utils/paginacion.util';
import { anioDeNegocio, getFechaUTC6 } from '../common/utils/date.util';
import { urlCancelado, urlExito } from '../common/utils/urls.util';
import {
  generarCorrelativo,
  generarCorrelativoContinuo,
} from '../common/utils/correlativo.util';
import {
  construirQrDeTicket,
  firmarNumeroTicket,
  verificarFirmaDispositivo,
  verificarFirmaTicket,
} from '../common/utils/qr.util';
import {
  resolverTarifaEn,
  resolverTarifaGuiaEn,
} from '../tarifas/resolver-tarifa.util';
import { GuiasService } from '../guias/guias.service';
import { RecurrenteService } from '../pagos/recurrente.service';
import { MailService } from '../mail/mail.service';
import {
  ESTADO_PAGO_PAGADO,
  ESTADO_PAGO_PENDIENTE,
} from '../pagos/pagos.service';
import { EmitirTicketDto } from './dto/emitir-ticket.dto';
import { QueryTicketDto } from './dto/query-ticket.dto';
import { ValidarTicketDto } from './dto/validar-ticket.dto';

/** Códigos de catálogo sobre los que se apoyan las reglas de negocio. */
export const ORIGEN_EXTRANJERO = 'extranjero';
/** Única atracción con recorrido corto/largo; en las demás no aplica. */
export const ATRACCION_CON_RECORRIDO = 'cuevas';
export const RECORRIDO_LARGO = 'largo';

/** Series del ticket de visitante en las cuevas, cada una con su contador. */
export const SERIES_CUEVAS = ['ERC', 'ERL', 'NRC', 'NRL'] as const;

/** Prefijo del folio fuera de las cuevas (`TCK-2026-000001`). */
export function prefijoTicket() {
  return (process.env.TICKET_SERIE || 'TCK').toUpperCase();
}

/** E/N por origen + R + C/L por recorrido: `ERC`, `NRL`... */
export function serieCuevas(codigoOrigen: string, codigoRecorrido: string) {
  return `${codigoOrigen === ORIGEN_EXTRANJERO ? 'E' : 'N'}R${codigoRecorrido === RECORRIDO_LARGO ? 'L' : 'C'}`;
}
export const CATEGORIA_NINO_MENOR = 'nino_menor';
export const CATEGORIA_CENTRO_EDUCATIVO = 'centro_educativo';

export const TIPO_TICKET_VISITANTE = 'VISITANTE';
export const TIPO_TICKET_GUIA = 'GUIA';

const INCLUDE_TICKET = {
  atraccion: { select: { id: true, codigo: true, nombre: true } },
  origen: { select: { id: true, codigo: true, nombre: true } },
  pais: { select: { id: true, nombre: true, codigoIso: true } },
  tipoRecorrido: { select: { id: true, codigo: true, nombre: true } },
  guia: { select: { id: true, nombre: true, tieneCarnet: true } },
  usuario: { select: { id: true, nombre: true, correo: true } },
  visitantePorTickets: { include: { tipoVisitantes: true } },
  ticketPagos: { include: { opcionPago: true } },
  // La taquilla emisora viaja para poder armar el QR de un pase offline con el
  // campo `dispositivo`: sin él, el lector depende de que el servidor deduzca la
  // serie del folio, y eso se cae en cuanto cambie el formato del folio.
  dispositivoTaquilla: { select: { idDispositivo: true, serie: true } },
};

@Injectable()
export class TicketsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cajasService: CajasService,
    private readonly bitacoraService: BitacoraService,
    private readonly recurrente: RecurrenteService,
    private readonly mailService: MailService,
  ) {}

  private async obtenerNombreEjecutor(tx: any, ejecutor?: EjecutorInfo) {
    let nombreEjecutor = ejecutor?.email;
    if (ejecutor?.id) {
      const uEj = await tx.usuario.findUnique({ where: { id: ejecutor.id } });
      if (uEj) nombreEjecutor = uEj.nombre;
    }
    return nombreEjecutor;
  }

  /**
   * No se vende sin caja abierta: el ticket es un ingreso y debe quedar
   * asociado al arqueo del turno vigente.
   */
  /**
   * El mensaje se pasa por parámetro porque las dos operaciones que usan esta
   * comprobación necesitan decir cosas distintas.
   *
   * Al emitir, «abra la caja» es la instrucción correcta. Al anular no: el ticket
   * pertenece a SU caja, y si esa ya cerró, abrir otra no cambia nada — el arqueo
   * viejo quedó congelado. Con el mensaje de emisión, quien intentaba anular salía a
   * abrir una caja que no le iba a servir de nada.
   */
  private async exigirCajaAbierta(
    tx: any,
    idAperturaCaja: number,
    mensaje = 'No hay una caja abierta para emitir el ticket. Abra la caja antes de vender.',
  ) {
    const caja = await tx.aperturaCaja.findUnique({
      where: { id: idAperturaCaja },
      include: { estado: true },
    });

    if (!caja || caja.anulado || caja.estado.nombre !== 'Abierta') {
      throw new BadRequestException(mensaje);
    }

    return caja;
  }

  /**
   * Folio oficial, el mismo con o sin conexión: visitante de las cuevas en su
   * serie de origen y recorrido (`ERC-0001`); lo demás y el guía, `TCK-AAAA-…`.
   *
   * `propuesto` es el número que una taquilla ya imprimió sin conexión: se
   * respeta si sigue libre y es de la serie que corresponde a la venta; si no,
   * se da el siguiente. Requiere transacción Serializable.
   */
  async asignarNumeroTicket(
    tx: any,
    tipoTicket: string,
    origen: { codigo: string },
    tipoRecorrido: { codigo: string } | null,
    propuesto?: string,
  ): Promise<string> {
    const numeroPropuesto = (patron: RegExp) => {
      const coincidencia = propuesto ? patron.exec(propuesto) : null;
      return coincidencia ? Number(coincidencia[1]) : undefined;
    };

    if (tipoTicket === TIPO_TICKET_VISITANTE && tipoRecorrido) {
      const serie = serieCuevas(origen.codigo, tipoRecorrido.codigo);
      return generarCorrelativoContinuo(
        tx,
        serie,
        4,
        numeroPropuesto(new RegExp(`^${serie}-([0-9]+)$`)),
      );
    }

    // El año del folio es el de Guatemala, no el que lea el proceso.
    const anio = anioDeNegocio();
    const prefijo = prefijoTicket();
    return generarCorrelativo(
      tx,
      prefijo,
      anio,
      6,
      numeroPropuesto(new RegExp(`^${prefijo}-${anio}-([0-9]+)$`)),
    );
  }

  /**
   * Resuelve la tarifa en servidor. El cliente nunca envía precios.
   *
   * `fecha` es el momento de la venta: ahora para la emisión online, y la
   * `fechaEmision` del dispositivo cuando se sube una venta offline, que puede ser
   * de otro día y regirse por otro precio.
   */
  private async obtenerPrecioVigente(
    tx: any,
    idAtraccion: number,
    idOrigen: number,
    idTipoRecorrido: number | null,
    tipoVisitante: { id: number; codigo: string; nombre: string },
    fecha: Date = new Date(),
  ): Promise<Prisma.Decimal> {
    // El menor de 7 años siempre entra gratis, exista o no una tarifa cargada.
    if (tipoVisitante.codigo === CATEGORIA_NINO_MENOR) {
      return new Prisma.Decimal(0);
    }

    const tarifa = await resolverTarifaEn(
      tx,
      { idAtraccion, idOrigen, idTipoVisitante: tipoVisitante.id, idTipoRecorrido },
      fecha,
    );

    if (!tarifa) {
      throw new BadRequestException(
        `No hay una tarifa vigente para '${tipoVisitante.nombre}' en esa combinación de atracción y origen.`,
      );
    }

    return new Prisma.Decimal(tarifa.precio);
  }

  /**
   * Crea el link de pago (`checkout_url`) para una forma de pago que no es efectivo.
   * Ese link es el que se copia y se envía al cliente por correo o WhatsApp.
   *
   * Si la pasarela falla, la excepción aborta la transacción y **la venta no se
   * registra**: es preferible a dejar un ticket sin forma de cobrarlo.
   */
  private async crearLinkDePago(concepto: string, monto: Prisma.Decimal) {
    const centavos = monto.mul(100).toDecimalPlaces(0).toNumber();

    const checkout = await this.recurrente.crearCheckout({
      concepto,
      montoEnCentavos: centavos,
      // Salen de `APP_URL`: antes caían a `localhost:3000` si la variable faltaba,
      // y en producción eso manda al visitante a su propia máquina. El cobro se
      // hace igual y el pase no se confirma nunca.
      successUrl: urlExito(),
      cancelUrl: urlCancelado(),
    });

    return { idPagoPasarela: checkout.id, checkoutUrl: checkout.checkout_url };
  }

  /**
   * Datos de pago según la forma elegida:
   * el efectivo se cobra en el acto; la tarjeta genera un link y queda pendiente
   * hasta que la pasarela confirme.
   */
  private async prepararPago(
    opcionPago: any,
    monto: Prisma.Decimal,
    concepto: string,
  ) {
    // Con monto cero (solo visitantes gratuitos) no hay nada que cobrar: pedirle a
    // la pasarela un checkout de Q0 abortaba la venta o dejaba el pase inactivo.
    if (opcionPago.esEfectivo || monto.isZero()) {
      return { estadoPago: ESTADO_PAGO_PAGADO, fechaPago: getFechaUTC6() };
    }

    const { idPagoPasarela, checkoutUrl } = await this.crearLinkDePago(
      concepto,
      monto,
    );
    return { estadoPago: ESTADO_PAGO_PENDIENTE, idPagoPasarela, checkoutUrl };
  }

  /**
   * @param reutilizarExistente Cuando el modo es 'nuevo' y el nombre ya está en uso,
   *   devuelve el guía existente en vez de rechazar. Lo necesita la subida offline:
   *   es normal que el mismo guía nuevo acompañe a varios grupos en un turno, y la
   *   primera venta lo crea. Rechazar las siguientes perdería ventas ya cobradas.
   *   En la emisión online se mantiene el rechazo, porque ahí el taquillero puede
   *   corregir en el momento y elegirlo de la lista.
   */
  async resolverGuia(
    tx: any,
    dto: EmitirTicketDto,
    ahora: Date,
    reutilizarExistente = false,
  ) {
    const guiaDto = dto.guia;
    if (!guiaDto) return null;

    if (guiaDto.modo === 'existente') {
      if (!guiaDto.idGuia) {
        throw new BadRequestException(
          'Debe indicar el guía cuando el modo es "existente".',
        );
      }

      const guia = await tx.guia.findUnique({ where: { id: guiaDto.idGuia } });
      if (!guia || guia.anulado) {
        throw new BadRequestException(
          `El guía con ID ${guiaDto.idGuia} no existe o se encuentra anulado.`,
        );
      }
      return guia;
    }

    if (!guiaDto.nombre) {
      throw new BadRequestException(
        'Debe indicar el nombre del guía cuando el modo es "nuevo".',
      );
    }

    if (guiaDto.tieneCarnet === true && !guiaDto.numeroCarnet) {
      throw new BadRequestException(
        'Debe indicar el número de carnet cuando el guía tiene carnet.',
      );
    }

    if (reutilizarExistente) {
      const existente = await tx.guia.findFirst({
        where: { nombre: guiaDto.nombre.trim(), anulado: false },
      });
      if (existente) return existente;
    } else {
      // Sin esta verificación, escribir dos veces el mismo nombre creaba dos guías y
      // el selector terminaba lleno de repetidos.
      await GuiasService.exigirNombreLibre(tx, guiaDto.nombre);
    }

    // El guía nuevo queda registrado en el catálogo para futuras emisiones.
    return tx.guia.create({
      data: {
        nombre: guiaDto.nombre,
        tieneCarnet: guiaDto.tieneCarnet ?? false,
        numeroCarnet: guiaDto.tieneCarnet ? guiaDto.numeroCarnet : null,
        fechaCreacion: ahora,
        fechaActualizacion: ahora,
      },
    });
  }

  /**
   * Todo lo que el formulario de emisión necesita para armarse, en una sola llamada.
   * Son datos de configuración: se consultan al abrir el formulario y alimentan
   * el `POST /tickets/emitir`. Por eso no tienen CRUD propio.
   */
  async obtenerCatalogos() {
    const [
      atracciones,
      origenes,
      paises,
      tiposVisitante,
      tiposRecorrido,
      opcionesPago,
      guias,
      tarifas,
      tarifaGuia,
      duracionesRecorrido,
    ] = await Promise.all([
      this.prisma.atraccion.findMany({
        where: { anulado: false },
        select: { id: true, codigo: true, nombre: true },
        orderBy: { nombre: 'asc' },
      }),
      this.prisma.origenVisitante.findMany({
        where: { anulado: false },
        select: { id: true, codigo: true, nombre: true },
        orderBy: { nombre: 'asc' },
      }),
      this.prisma.pais.findMany({
        where: { anulado: false },
        select: { id: true, nombre: true, codigoIso: true },
        orderBy: { nombre: 'asc' },
      }),
      this.prisma.tipoVisitante.findMany({
        where: { anulado: false },
        select: { id: true, codigo: true, nombre: true },
        orderBy: { id: 'asc' },
      }),
      this.prisma.tipoRecorrido.findMany({
        where: { anulado: false },
        select: { id: true, codigo: true, nombre: true },
        orderBy: { id: 'asc' },
      }),
      this.prisma.opcionPago.findMany({
        where: { anulado: false },
        select: { id: true, nombre: true, esEfectivo: true },
        orderBy: { nombre: 'asc' },
      }),
      this.prisma.guia.findMany({
        where: { anulado: false },
        select: { id: true, nombre: true, tieneCarnet: true },
        orderBy: { nombre: 'asc' },
      }),
      this.prisma.tarifa.findMany({
        where: { vigenteHasta: null, anulado: false },
        select: {
          idAtraccion: true,
          idOrigen: true,
          idTipoVisitante: true,
          idTipoRecorrido: true,
          precio: true,
        },
      }),
      this.prisma.tarifaGuia.findFirst({
        where: { vigenteHasta: null },
        select: { precio: true },
      }),
      this.prisma.duracionRecorrido.findMany({
        select: { idAtraccion: true, idTipoRecorrido: true, minutos: true },
      }),
    ]);

    return {
      atracciones,
      origenes,
      paises,
      tiposVisitante,
      tiposRecorrido,
      opcionesPago,
      guias,
      // Precios vigentes por combinación; el servidor los vuelve a resolver al
      // emitir, así que esto es solo para que el formulario muestre el total.
      tarifas,
      precioTicketGuia: tarifaGuia ? tarifaGuia.precio : null,
      duracionesRecorrido,
    };
  }

  /**
   * Agrega el QR codificado y el estado de pago del ticket para el frontend.
   * Si tiene pagos pendientes de confirmación, se envía como 'Pago pendiente'.
   */
  private formatearTicket(ticket: any) {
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

    const tienePendiente =
      ticket.estadoPago === ESTADO_PAGO_PENDIENTE ||
      ticket.estadoPago === 'Pago pendiente' ||
      pagos.some(
        (p: any) =>
          !p.anulado &&
          (p.estadoPago === ESTADO_PAGO_PENDIENTE ||
            p.estadoPago === 'Pago pendiente'),
      );

    /**
     * Hay un pago vigente que no está confirmado ni está pendiente: cancelado o
     * fallido, que es lo que ahora escribe el webhook ante un `intent.failed`.
     *
     * Sin esta tercera rama, «no pendiente» se leía como «pagado» y un pase cuyo
     * cobro se cayó se anunciaba como PAGADO, tanto acá como en el PDF.
     */
    const tieneNoConfirmado = pagos.some(
      (p: any) =>
        !p.anulado &&
        p.estadoPago !== ESTADO_PAGO_PAGADO &&
        p.estadoPago !== ESTADO_PAGO_PENDIENTE &&
        p.estadoPago !== 'Pago pendiente',
    );

    const estadoPago = ticket.anulado
      ? 'CANCELADO'
      : tienePendiente
        ? 'Pago pendiente'
        : tieneNoConfirmado
          ? 'Pago no confirmado'
          : 'PAGADO';

    return {
      ...ticket,
      estadoPago,
      qr: construirQrDeTicket(ticket),
    };
  }

  /**
   * Valida los catálogos de la venta y calcula el desglose por categoría.
   *
   * Es la parte que comparten la emisión online y la subida de ventas offline: las
   * mismas reglas de negocio (país obligatorio para extranjero, centro educativo no
   * aplica a extranjero, menor de 7 años gratis) tienen que regir en los dos
   * caminos, y duplicarlas garantizaría que con el tiempo divergieran.
   *
   * @param fecha Momento de la venta, que decide qué tarifa aplica. Ahora para la
   *   emisión online; la `fechaEmision` del dispositivo para una venta offline.
   */
  async prepararEmision(
    tx: any,
    dto: EmitirTicketDto,
    fecha: Date = new Date(),
  ) {
    const [atraccion, origen, opcionPago] = await Promise.all([
      tx.atraccion.findUnique({ where: { id: dto.idAtraccion } }),
      tx.origenVisitante.findUnique({ where: { id: dto.idOrigen } }),
      tx.opcionPago.findUnique({ where: { id: dto.idOpcionPago } }),
    ]);

    if (!atraccion || atraccion.anulado) {
      throw new BadRequestException(
        'La atracción indicada no existe o está anulada.',
      );
    }
    if (!origen || origen.anulado) {
      throw new BadRequestException(
        'El origen de visitante indicado no existe o está anulado.',
      );
    }
    // Fuera de las cuevas el recorrido no aplica: se ignora aunque venga.
    let tipoRecorrido: any = null;
    if (atraccion.codigo === ATRACCION_CON_RECORRIDO) {
      if (!dto.idTipoRecorrido) {
        throw new BadRequestException(
          'Debe indicar el tipo de recorrido para el acceso a las cuevas.',
        );
      }
      tipoRecorrido = await tx.tipoRecorrido.findUnique({
        where: { id: dto.idTipoRecorrido },
      });
      if (!tipoRecorrido || tipoRecorrido.anulado) {
        throw new BadRequestException(
          'El tipo de recorrido indicado no existe o está anulado.',
        );
      }
    }
    if (!opcionPago || opcionPago.anulado) {
      throw new BadRequestException(
        'La forma de pago indicada no existe o está anulada.',
      );
    }

    const esExtranjero = origen.codigo === ORIGEN_EXTRANJERO;
    let idPais: number | null = null;

    if (esExtranjero) {
      if (!dto.idPais) {
        throw new BadRequestException(
          'Debe indicar el país de origen cuando el visitante es extranjero.',
        );
      }
      const pais = await tx.pais.findUnique({ where: { id: dto.idPais } });
      if (!pais || pais.anulado) {
        throw new BadRequestException(
          `El país con ID ${dto.idPais} no existe o está anulado.`,
        );
      }
      idPais = pais.id;
    }

    // Solo interesan las categorías con cantidad real.
    const cantidades = dto.cantidades.filter((c) => c.cantidad > 0);
    const totalPersonas = cantidades.reduce((suma, c) => suma + c.cantidad, 0);

    if (totalPersonas < 1) {
      throw new BadRequestException(
        'Debe registrar al menos una persona en el ticket.',
      );
    }

    const detalles: Array<{
      idTipoVisitante: number;
      cantidad: number;
      precioUnitario: Prisma.Decimal;
      subtotal: Prisma.Decimal;
    }> = [];
    let montoVisitantes = new Prisma.Decimal(0);

    for (const item of cantidades) {
      const tipoVisitante = await tx.tipoVisitante.findUnique({
        where: { id: item.idTipoVisitante },
      });

      if (!tipoVisitante || tipoVisitante.anulado) {
        throw new BadRequestException(
          `El tipo de visitante con ID ${item.idTipoVisitante} no existe o está anulado.`,
        );
      }

      if (esExtranjero && tipoVisitante.codigo === CATEGORIA_CENTRO_EDUCATIVO) {
        throw new BadRequestException(
          'La categoría de centro educativo no está disponible para visitantes extranjeros.',
        );
      }

      const precioUnitario = await this.obtenerPrecioVigente(
        tx,
        atraccion.id,
        origen.id,
        tipoRecorrido?.id ?? null,
        tipoVisitante,
        fecha,
      );
      const subtotal = precioUnitario.mul(item.cantidad);

      detalles.push({
        idTipoVisitante: tipoVisitante.id,
        cantidad: item.cantidad,
        precioUnitario,
        subtotal,
      });
      montoVisitantes = montoVisitantes.plus(subtotal);
    }

    return {
      atraccion,
      origen,
      tipoRecorrido,
      opcionPago,
      idPais,
      detalles,
      montoVisitantes,
      totalPersonas,
    };
  }

  async emitir(dto: EmitirTicketDto, ejecutor?: EjecutorInfo) {
    if (!ejecutor?.id) {
      throw new BadRequestException(
        'No se pudo determinar el usuario que emite el ticket.',
      );
    }

    const cajaActual = await this.cajasService.obtenerActual();
    if (!cajaActual) {
      throw new BadRequestException(
        'No hay una caja abierta para emitir el ticket. Abra la caja antes de vender.',
      );
    }

    return this.prisma.$transaction(
      async (tx) => {
        // La caja pudo cerrarse entre la consulta anterior y esta transacción.
        await this.exigirCajaAbierta(tx, cajaActual.id);

        const {
          atraccion,
          origen,
          tipoRecorrido,
          opcionPago,
          idPais,
          detalles,
          montoVisitantes,
          totalPersonas,
        } = await this.prepararEmision(tx, dto);

        const ahora = getFechaUTC6();
        const guia = await this.resolverGuia(tx, dto, ahora);

        // Con tarjeta esto llama a la pasarela desde dentro de la transacción.
        // Se acepta porque el efectivo —la mayoría de las ventas— nunca pasa por aquí,
        // y la llamada tiene un tope de 15 s.
        const pagoVisitante = await this.prepararPago(
          opcionPago,
          montoVisitantes,
          `Ingreso ${atraccion.nombre} - ${dto.nombreGrupo}`,
        );

        const grupo = await tx.grupoEmision.create({
          data: {
            idUsuario: ejecutor.id,
            idAperturaCaja: cajaActual.id,
            fechaCreacion: ahora,
          },
        });

        const datosComunes = {
          idGrupoEmision: grupo.id,
          idTipoRecorrido: tipoRecorrido?.id ?? null,
          idAperturaCaja: cajaActual.id,
          idUsuario: ejecutor.id,
          idAtraccion: atraccion.id,
          idOrigen: origen.id,
          idPais,
          idGuia: guia?.id ?? null,
          fechaCreacion: ahora,
          fechaActualizacion: ahora,
        };

        // --- Ticket del visitante ---
        const numeroVisitante = await this.asignarNumeroTicket(
          tx,
          TIPO_TICKET_VISITANTE,
          origen,
          tipoRecorrido,
        );
        const ticketVisitante = await tx.ticket.create({
          data: {
            ...datosComunes,
            numeroTicket: numeroVisitante,
            tipoTicket: TIPO_TICKET_VISITANTE,
            nombre: dto.nombreGrupo,
            cantidadPersonas: totalPersonas,
            montoTotal: montoVisitantes,
            observaciones: dto.notas,
            qrFirma: firmarNumeroTicket(numeroVisitante),
            visitantePorTickets: { create: detalles },
            ticketPagos: {
              create: {
                idOpcionPago: opcionPago.id,
                monto: montoVisitantes,
                ...pagoVisitante,
                fechaCreacion: ahora,
                fechaActualizacion: ahora,
              },
            },
          },
          include: INCLUDE_TICKET,
        });

        const tickets = [ticketVisitante];

        // --- Ticket independiente del guía sin carnet ---
        if (guia && !guia.tieneCarnet) {
          const tarifaGuia = await resolverTarifaGuiaEn(tx);

          if (!tarifaGuia) {
            throw new BadRequestException(
              'No hay una tarifa vigente para el ticket de guía. Configure el catálogo de tarifas.',
            );
          }

          const opcionPagoGuia = dto.guia?.idOpcionPagoGuia
            ? await tx.opcionPago.findUnique({
                where: { id: dto.guia.idOpcionPagoGuia },
              })
            : opcionPago;

          if (!opcionPagoGuia || opcionPagoGuia.anulado) {
            throw new BadRequestException(
              'La forma de pago del ticket de guía no existe o está anulada.',
            );
          }

          const montoGuia = new Prisma.Decimal(tarifaGuia.precio);
          const numeroGuia = await this.asignarNumeroTicket(
            tx,
            TIPO_TICKET_GUIA,
            origen,
            tipoRecorrido,
          );

          const ticketGuia = await tx.ticket.create({
            data: {
              ...datosComunes,
              numeroTicket: numeroGuia,
              tipoTicket: TIPO_TICKET_GUIA,
              nombre: guia.nombre,
              cantidadPersonas: 1,
              montoTotal: montoGuia,
              observaciones: `Ticket de guía sin carnet asociado al grupo '${dto.nombreGrupo}'.`,
              qrFirma: firmarNumeroTicket(numeroGuia),
              ticketPagos: {
                create: {
                  idOpcionPago: opcionPagoGuia.id,
                  monto: montoGuia,
                  ...(await this.prepararPago(
                    opcionPagoGuia,
                    montoGuia,
                    `Ticket de guía ${guia.nombre}`,
                  )),
                  fechaCreacion: ahora,
                  fechaActualizacion: ahora,
                },
              },
            },
            include: INCLUDE_TICKET,
          });

          tickets.push(ticketGuia);
        }

        const montoTotalGeneral = tickets.reduce(
          (suma, t) => suma.plus(new Prisma.Decimal(t.montoTotal)),
          new Prisma.Decimal(0),
        );

        await BitacoraService.registrarEnTransaccion(tx, {
          idUsuario: ejecutor.id,
          usuarioNombre: await this.obtenerNombreEjecutor(tx, ejecutor),
          accion: 'EMITIR_TICKET',
          modulo: 'Tickets',
          descripcion:
            `Se emitieron ${tickets.length} ticket(s) [${tickets.map((t) => t.numeroTicket).join(', ')}] ` +
            `para '${dto.nombreGrupo}' en '${atraccion.nombre}' (${origen.nombre}), ` +
            `${totalPersonas} persona(s), total ${montoTotalGeneral.toString()}.`,
        });

        return {
          idGrupoEmision: grupo.id,
          montoVisitantes: montoVisitantes.toString(),
          montoGuia:
            tickets.length > 1 ? tickets[1].montoTotal.toString() : null,
          montoTotalGeneral: montoTotalGeneral.toString(),
          tickets: tickets.map((t) => this.formatearTicket(t)),
        };
      },
      // Serializable: el correlativo y la unicidad del folio dependen de que dos
      // emisiones concurrentes no lean el mismo último número.
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  async findAll(query: QueryTicketDto) {
    const {
      buscar,
      idAtraccion,
      idOpcionPago,
      idOrigen,
      idPais,
      fechaInicio,
      fechaFin,
      incluirAnulados,
    } = query || {};

    const paginacion = resolverPaginacion(query);

    const where: any = {};

    if (incluirAnulados !== 'true') where.anulado = false;
    if (idAtraccion) where.idAtraccion = idAtraccion;
    if (idOrigen) where.idOrigen = idOrigen;
    if (idPais) where.idPais = idPais;
    if (idOpcionPago)
      where.ticketPagos = { some: { idOpcionPago, anulado: false } };

    if (fechaInicio || fechaFin) {
      where.fechaCreacion = {};
      if (fechaInicio) where.fechaCreacion.gte = new Date(fechaInicio);
      if (fechaFin) where.fechaCreacion.lte = new Date(fechaFin);
    }

    if (buscar) {
      where.OR = [
        { nombre: { contains: buscar } },
        { numeroTicket: { contains: buscar } },
        { folioDispositivo: { contains: buscar } },
        { guia: { nombre: { contains: buscar } } },
      ];
    }

    // Las métricas se agregan en el servidor: el cliente no debe traerse el dataset
    // completo solo para sumar.
    //
    // Lo recaudado y las personas se cuentan **siempre** sobre los tickets vigentes,
    // aunque el listado incluya los anulados: un ticket anulado no cobró nada ni
    // dejó entrar a nadie, y ya salió del arqueo de su caja. Sumarlo mostraría una
    // recaudación que no existe con solo pedir `incluirAnulados=true`.
    const whereVigentes = { ...where, anulado: false };

    // Las cifras describen **el mismo conjunto que el listado**: si los anulados no
    // se están mostrando, tampoco se reportan. Así se cumple siempre
    // `totalTickets = ticketsVigentes + ticketsAnulados`.
    const listadoIncluyeAnulados = where.anulado !== false;
    const SIN_ANULADOS = { _sum: { montoTotal: null }, _count: { _all: 0 } };

    const [datos, total, vigentes, anulados] = await Promise.all([
      this.prisma.ticket.findMany({
        where,
        include: INCLUDE_TICKET,
        // El folio es texto: su orden alfabético no es el cronológico.
        // El desempate por `id` no es decorativo: SQL Server resuelve `skip`/`take`
        // con OFFSET..FETCH, y sobre una clave de orden que se repite no garantiza
        // un orden estable entre páginas: una fila puede salir dos veces o ninguna.
        orderBy: [{ fechaCreacion: 'desc' }, { id: 'desc' }],
        skip: paginacion.skip,
        take: paginacion.take,
      }),
      this.prisma.ticket.count({ where }),
      this.prisma.ticket.aggregate({
        where: whereVigentes,
        _sum: { montoTotal: true, cantidadPersonas: true },
        _count: { _all: true },
      }),
      listadoIncluyeAnulados
        ? this.prisma.ticket.aggregate({
            where: { ...where, anulado: true },
            _sum: { montoTotal: true },
            _count: { _all: true },
          })
        : Promise.resolve(SIN_ANULADOS),
    ]);

    return {
      ...construirRespuestaPaginada(
        datos.map((t) => this.formatearTicket(t)),
        total,
        paginacion,
      ),
      metricas: {
        // Cuántos trae el listado con el filtro aplicado; cuadra con la paginación.
        totalTickets: total,
        ticketsVigentes: vigentes._count._all,
        totalPersonas: vigentes._sum.cantidadPersonas ?? 0,
        montoRecaudado: (
          vigentes._sum.montoTotal ?? new Prisma.Decimal(0)
        ).toString(),
        ticketsAnulados: anulados._count._all,
        montoAnulado: (
          anulados._sum.montoTotal ?? new Prisma.Decimal(0)
        ).toString(),
      },
    };
  }

  /**
   * @param cliente Transacción en curso, para leer un ticket recién creado que
   *   todavía no está confirmado. Sin esto, la subida offline no podría devolver
   *   el ticket que acaba de insertar dentro de su propia transacción.
   */
  /**
   * El ticket real detrás de un QR, aunque el papel diga otro número: si dos
   * taquillas imprimieron el mismo sin conexión, el servidor le dio a una el
   * siguiente. Con `dispositivo` se busca lo que imprimió ESA taquilla; sin él,
   * es un pase del servidor y su número es el oficial.
   */
  async buscarPorQr(numeroTicket: string, dispositivo?: string) {
    const encontrado = await this.prisma.ticket.findFirst({
      where: dispositivo
        ? {
            folioDispositivo: numeroTicket,
            dispositivoTaquilla: { idDispositivo: dispositivo },
          }
        : { numeroTicket },
      select: { id: true },
    });

    if (!encontrado) {
      throw new NotFoundException(
        `No hay ningún ticket registrado para el QR ${numeroTicket}. Si se vendió sin conexión, puede que aún no se haya sincronizado.`,
      );
    }

    return this.findOne(encontrado.id);
  }

  async findOne(id: number, cliente?: any) {
    const ticket = await (cliente ?? this.prisma).ticket.findUnique({
      where: { id },
      include: INCLUDE_TICKET,
    });

    if (!ticket) {
      throw new NotFoundException(`No se encontró el ticket con el ID ${id}.`);
    }

    return this.formatearTicket(ticket);
  }

  /**
   * Envía por correo el enlace de pago de un ticket con tarjeta.
   *
   * El enlace **no viaja en la petición**: se lee del `TicketPago` guardado. Si
   * lo mandara el cliente, este endpoint sería un relé para enviar cualquier URL
   * a cualquier dirección con el nombre del parque en el remitente.
   */
  async enviarEnlacePago(id: number, correo: string, ejecutor?: EjecutorInfo) {
    const ticket = await this.findOne(id);

    if (ticket.anulado) {
      throw new BadRequestException(
        `El ticket ${ticket.numeroTicket} está anulado: su enlace de pago ya no sirve.`,
      );
    }

    const pagos: any[] = Array.isArray(ticket.ticketPagos)
      ? ticket.ticketPagos
      : [];
    const pendiente = pagos.find(
      (p) => !p.anulado && p.estadoPago === 'PENDIENTE' && p.checkoutUrl,
    );

    if (!pendiente) {
      const yaPagado = pagos.some(
        (p) => !p.anulado && p.estadoPago === 'PAGADO',
      );
      throw new BadRequestException(
        yaPagado
          ? `El ticket ${ticket.numeroTicket} ya está pagado: no hay enlace que enviar.`
          : `El ticket ${ticket.numeroTicket} no tiene un enlace de pago pendiente.`,
      );
    }

    await this.mailService.enviarEnlacePago({
      correo,
      nombre: ticket.nombre,
      numeroTicket: ticket.numeroTicket,
      montoTotal: `Q${Number(ticket.montoTotal).toFixed(2)}`,
      atraccion: ticket.atraccion?.nombre ?? null,
      checkoutUrl: pendiente.checkoutUrl,
    });

    // Queda en bitácora a quién se le mandó: el enlace permite pagar, y saber a
    // qué dirección salió es parte de poder auditar un cobro.
    await BitacoraService.registrarEnTransaccion(this.prisma, {
      idUsuario: ejecutor?.id,
      usuarioNombre: await this.obtenerNombreEjecutor(this.prisma, ejecutor),
      accion: 'ENVIAR_ENLACE_PAGO',
      modulo: 'Tickets',
      descripcion: `Se envió el enlace de pago del ticket ${ticket.numeroTicket} a ${correo}.`,
    });

    return {
      mensaje: `Enlace de pago enviado a ${correo}.`,
      numeroTicket: ticket.numeroTicket,
      correo,
    };
  }

  async anular(id: number, ejecutor?: EjecutorInfo) {
    return this.prisma.$transaction(async (tx) => {
      const ticket = await tx.ticket.findUnique({ where: { id } });

      if (!ticket) {
        throw new NotFoundException(
          `No se encontró el ticket con el ID ${id}.`,
        );
      }

      if (ticket.anulado) {
        throw new BadRequestException(
          `El ticket ${ticket.numeroTicket} ya se encuentra anulado.`,
        );
      }

      await this.exigirCajaAbierta(
        tx,
        ticket.idAperturaCaja,
        `La caja ${ticket.idAperturaCaja}, a la que entró el ticket ${ticket.numeroTicket}, ya está cerrada. ` +
          'Anularlo ahora alteraría un arqueo congelado, así que debe registrarse como ajuste posterior al cierre.',
      );

      const ahora = getFechaUTC6();
      const anulado = await tx.ticket.update({
        where: { id },
        data: { anulado: true, fechaActualizacion: ahora },
        include: INCLUDE_TICKET,
      });

      // Los pagos también se anulan: si no, el arqueo seguiría contando el ingreso.
      await tx.ticketPago.updateMany({
        where: { idTicket: id, anulado: false },
        data: { anulado: true, fechaActualizacion: ahora },
      });

      await BitacoraService.registrarEnTransaccion(tx, {
        idUsuario: ejecutor?.id,
        usuarioNombre: await this.obtenerNombreEjecutor(tx, ejecutor),
        accion: 'ANULAR_TICKET',
        modulo: 'Tickets',
        descripcion: `Se anuló el ticket ${anulado.numeroTicket} y sus pagos asociados.`,
      });

      return this.formatearTicket(anulado);
    });
  }

  /**
   * Control de acceso en taquilla. Verifica la firma del QR y sella el primer uso;
   * cualquier intento posterior se rechaza y queda registrado en bitácora.
   */
  async validar(dto: ValidarTicketDto, ejecutor?: EjecutorInfo) {
    const registrarIntento = async (resultado: string) => {
      await this.bitacoraService.registrar({
        idUsuario: ejecutor?.id,
        usuarioNombre: ejecutor?.email,
        accion: 'VALIDAR_TICKET',
        modulo: 'Tickets',
        descripcion: `Validación del ticket ${dto.numeroTicket}: ${resultado}.`,
      });
    };

    // Dos esquemas de firma conviven. El pase normal lo firma el servidor con HMAC;
    // el emitido sin conexión lo firma la propia taquilla con su llave privada, y se
    // comprueba con la pública que dejó registrada.
    //
    // El pase de taquilla lleva el número oficial (ERC-0005), igual que uno del
    // servidor, así que el folio ya no dice quién lo emitió: lo dice `dispositivo`,
    // que el QR de taquilla trae siempre.
    const taquilla = dto.dispositivo
      ? await this.prisma.dispositivoTaquilla.findUnique({
          where: { idDispositivo: dto.dispositivo },
        })
      : null;

    if (dto.dispositivo) {
      if (!taquilla) {
        await registrarIntento('RECHAZADO - dispositivo emisor desconocido');
        throw new UnauthorizedException(
          'El código QR no es válido o fue alterado.',
        );
      }

      // Revocar es lo que se hace con un equipo perdido: a partir de ahí sus pases
      // no abren la puerta, estén bien firmados o no.
      if (taquilla.revocado) {
        await registrarIntento(
          `RECHAZADO - dispositivo ${taquilla.serie} revocado`,
        );
        throw new UnauthorizedException(
          'El dispositivo que emitió este pase fue dado de baja. Consulte en taquilla.',
        );
      }

      if (
        !verificarFirmaDispositivo(
          dto.numeroTicket,
          dto.firma,
          taquilla.llavePublica,
        )
      ) {
        await registrarIntento('RECHAZADO - firma del dispositivo inválida');
        throw new UnauthorizedException(
          'El código QR no es válido o fue alterado.',
        );
      }
    } else if (!verificarFirmaTicket(dto.numeroTicket, dto.firma)) {
      await registrarIntento('RECHAZADO - firma del QR inválida');
      throw new UnauthorizedException(
        'El código QR no es válido o fue alterado.',
      );
    }

    // El pase de taquilla se busca por lo que imprimió ESA taquilla: dos equipos
    // sin conexión pudieron imprimir el mismo número, y el servidor le dio a uno
    // el siguiente al sincronizar.
    const ticket = await this.prisma.ticket.findFirst({
      where: taquilla
        ? {
            idDispositivoTaquilla: taquilla.id,
            folioDispositivo: dto.numeroTicket,
          }
        : { numeroTicket: dto.numeroTicket },
      include: INCLUDE_TICKET,
    });

    if (!ticket) {
      // Un pase de taquilla bien firmado que todavía no existe aquí no es un intento
      // de fraude: es una venta sin conexión sin subir. Se distingue del folio
      // inventado porque el mensaje tiene que decirle al portero qué hacer —pedir que
      // sincronicen— en vez de mandar al visitante de vuelta como si trajera algo falso.
      // Se mira la taquilla RESUELTA, no el campo del cuerpo: si se dedujo por la
      // serie del folio, el pase es igual de legítimo y el portero necesita la misma
      // explicación. Mirando `dto.dispositivo` se caía al 404 de folio inexistente,
      // que le dice al portero justo lo contrario de lo que pasa.
      if (taquilla) {
        await registrarIntento(
          'RECHAZADO - venta sin conexión aún no sincronizada',
        );
        // El `codigo` es el contrato: la puerta pinta este caso distinto del rechazo
        // por reuso, y hacerlo depender del texto lo rompería con solo reescribir la
        // frase. Se conserva `message` para lo que ya lo muestra.
        throw new ConflictException({
          codigo: 'PENDIENTE_SINCRONIZACION',
          numeroTicket: dto.numeroTicket,
          message:
            `El pase ${dto.numeroTicket} se emitió sin conexión y todavía no se ha sincronizado. ` +
            'Pida en taquilla que suban la cola pendiente y vuelva a intentarlo.',
        });
      }

      await registrarIntento('RECHAZADO - ticket inexistente');
      throw new NotFoundException(`No existe el ticket ${dto.numeroTicket}.`);
    }

    if (ticket.anulado) {
      await registrarIntento('RECHAZADO - ticket anulado');
      throw new ConflictException({
        codigo: 'TICKET_ANULADO',
        numeroTicket: dto.numeroTicket,
        message: `El ticket ${dto.numeroTicket} está anulado.`,
      });
    }

    if (ticket.fechaUso) {
      await registrarIntento(
        `RECHAZADO - ya utilizado el ${ticket.fechaUso.toISOString()}`,
      );
      throw new ConflictException({
        codigo: 'TICKET_YA_UTILIZADO',
        numeroTicket: dto.numeroTicket,
        fechaUso: ticket.fechaUso.toISOString(),
        message: `El ticket ${dto.numeroTicket} ya fue utilizado el ${ticket.fechaUso.toISOString()}.`,
      });
    }

    /**
     * El ticket se emite junto con el link de pago, así que su QR existe antes de
     * que la tarjeta se cobre. Sin esta verificación, bastaría generar un link y
     * presentarse en la entrada sin pagar.
     *
     * LA COMPROBACIÓN ES AFIRMATIVA, Y ESO NO ES UN DETALLE
     * ----------------------------------------------------
     * Antes solo se buscaba un pago `PENDIENTE` y se abría si no aparecía ninguno.
     * Eso daba por pagado todo lo que no estuviera pendiente, y dejó de ser cierto
     * en cuanto el webhook empezó a escribir `CANCELADO`: un cobro que se cayó salía
     * de la condición de «pendiente» y el pase abría la puerta sin haberse pagado.
     *
     * Ahora se exige lo contrario: al menos un pago vigente `PAGADO` y ninguno
     * vigente en otro estado. Es compatible con todas las vías de emisión, porque
     * las cuatro crean su fila de pago y el efectivo —tanto en taquilla como en la
     * subida sin conexión— nace `PAGADO`.
     *
     * Cada pase se juzga con SUS propios pagos: en una venta con guía sin carnet hay
     * dos tickets y dos cobros independientes, y el del visitante no tiene por qué
     * esperar al del guía.
     */
    const vigentes = (ticket.ticketPagos ?? []).filter((p: any) => !p.anulado);
    const noConfirmados = vigentes.filter(
      (p: any) => p.estadoPago !== ESTADO_PAGO_PAGADO,
    );

    if (vigentes.length === 0 || noConfirmados.length > 0) {
      const hayPendiente = noConfirmados.some(
        (p: any) =>
          p.estadoPago === ESTADO_PAGO_PENDIENTE ||
          p.estadoPago === 'Pago pendiente',
      );

      // El código `PAGO_PENDIENTE` se conserva para el caso pendiente: la puerta lo
      // pinta distinto del resto y cambiarlo rompería al cliente. Lo demás —cobro
      // cancelado, o un ticket sin ninguna fila de pago— es `PAGO_NO_CONFIRMADO`.
      const codigo = hayPendiente ? 'PAGO_PENDIENTE' : 'PAGO_NO_CONFIRMADO';

      await registrarIntento(
        hayPendiente
          ? 'RECHAZADO - pago pendiente de confirmación'
          : 'RECHAZADO - sin pago confirmado',
      );

      throw new ConflictException({
        codigo,
        numeroTicket: dto.numeroTicket,
        message: hayPendiente
          ? `El ticket ${dto.numeroTicket} tiene un pago pendiente de confirmación. ` +
            'No se permite el ingreso hasta que la pasarela confirme el cobro.'
          : `El ticket ${dto.numeroTicket} no tiene un pago confirmado. ` +
            'Consulte en taquilla antes de permitir el ingreso.',
      });
    }

    const usado = await this.prisma.ticket.update({
      where: { id: ticket.id },
      data: { fechaUso: getFechaUTC6(), idUsuarioUso: ejecutor?.id ?? null },
      include: INCLUDE_TICKET,
    });

    await registrarIntento('ACEPTADO - ingreso autorizado');

    return {
      valido: true,
      mensaje: 'Ingreso autorizado.',
      ticket: this.formatearTicket(usado),
    };
  }
}
