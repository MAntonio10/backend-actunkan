import { Test, TestingModule } from '@nestjs/testing';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BitacoraService } from '../bitacora/bitacora.service';
import { CajasService } from '../cajas/cajas.service';
import { TicketsService } from './tickets.service';
import { firmarNumeroTicket } from '../common/utils/qr.util';
import { RecurrenteService } from '../pagos/recurrente.service';
import { MailService } from '../mail/mail.service';

const EJECUTOR = { id: 1, email: 'qa@test.com' };

const ATRACCION = {
  id: 1,
  codigo: 'cuevas',
  nombre: 'Cuevas Actun Kan',
  anulado: false,
};
const NACIONAL = {
  id: 1,
  codigo: 'nacional',
  nombre: 'Nacional',
  anulado: false,
};
const EXTRANJERO = {
  id: 2,
  codigo: 'extranjero',
  nombre: 'Extranjero',
  anulado: false,
};
const RECORRIDO = {
  id: 1,
  codigo: 'corto',
  nombre: 'Recorrido corto',
  anulado: false,
};
const EFECTIVO = {
  id: 1,
  nombre: 'Efectivo',
  esEfectivo: true,
  anulado: false,
};

const ADULTO = { id: 1, codigo: 'adulto', nombre: 'Adulto', anulado: false };
const NINO = {
  id: 2,
  codigo: 'nino',
  nombre: 'Niño (7 años o más)',
  anulado: false,
};
const NINO_MENOR = {
  id: 3,
  codigo: 'nino_menor',
  nombre: 'Niño menor de 7 años',
  anulado: false,
};
const CENTRO_EDUCATIVO = {
  id: 4,
  codigo: 'centro_educativo',
  nombre: 'Centro educativo',
  anulado: false,
};

/** Tabla de precios del documento: nacional 20/10/0/5, extranjero 25/25/0. */
const PRECIOS: Record<number, Record<number, number>> = {
  [NACIONAL.id]: { [ADULTO.id]: 20, [NINO.id]: 10, [CENTRO_EDUCATIVO.id]: 5 },
  [EXTRANJERO.id]: { [ADULTO.id]: 25, [NINO.id]: 25 },
};

const crearTxMock = () => {
  const tx: any = {
    aperturaCaja: {
      findUnique: jest.fn().mockResolvedValue({
        id: 9,
        anulado: false,
        estado: { nombre: 'Abierta' },
      }),
    },
    atraccion: { findUnique: jest.fn().mockResolvedValue(ATRACCION) },
    origenVisitante: { findUnique: jest.fn().mockResolvedValue(NACIONAL) },
    tipoRecorrido: { findUnique: jest.fn().mockResolvedValue(RECORRIDO) },
    opcionPago: { findUnique: jest.fn().mockResolvedValue(EFECTIVO) },
    pais: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 50, nombre: 'España', anulado: false }),
    },
    tipoVisitante: {
      findUnique: jest.fn(({ where }: any) =>
        Promise.resolve(
          [ADULTO, NINO, NINO_MENOR, CENTRO_EDUCATIVO].find(
            (t) => t.id === where.id,
          ) ?? null,
        ),
      ),
    },
    tarifa: {
      findFirst: jest.fn(({ where }: any) => {
        const precio = PRECIOS[where.idOrigen]?.[where.idTipoVisitante];
        return Promise.resolve(precio === undefined ? null : { precio });
      }),
    },
    tarifaGuia: { findFirst: jest.fn().mockResolvedValue({ precio: 15 }) },
    // findFirst se usa para rechazar nombres de guía repetidos; sin coincidencia por defecto.
    guia: {
      findUnique: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn(),
    },
    grupoEmision: { create: jest.fn().mockResolvedValue({ id: 100 }) },
    correlativo: {
      upsert: jest.fn(),
    },
    ticket: { create: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    ticketPago: { updateMany: jest.fn() },
    usuario: {
      findUnique: jest.fn().mockResolvedValue({ id: 1, nombre: 'QA Tester' }),
    },
  };

  // Correlativo: incrementa en cada llamada, como haría el upsert real.
  let contador = 0;
  tx.correlativo.upsert.mockImplementation(() =>
    Promise.resolve({ ultimoNumero: ++contador }),
  );

  // Devuelve el ticket tal como se pidió crear, para poder inspeccionar montos y folio.
  tx.ticket.create.mockImplementation(({ data }: any) =>
    Promise.resolve({ id: 500 + contador, ...data }),
  );

  return tx;
};

describe('TicketsService', () => {
  let service: TicketsService;
  let tx: any;
  let prisma: any;
  let cajasService: any;
  let bitacoraService: any;
  let recurrente: any;
  let mailService: any;

  beforeEach(async () => {
    tx = crearTxMock();
    prisma = {
      $transaction: jest.fn((cb: any) => cb(tx)),
      ticket: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
        count: jest.fn(),
        aggregate: jest.fn(),
      },
      // Lo usa `obtenerNombreEjecutor` cuando se registra en bitácora fuera de
      // una transacción, como al enviar el enlace de pago.
      usuario: {
        findUnique: jest.fn().mockResolvedValue({ id: 1, nombre: 'QA Tester' }),
      },
    };
    cajasService = { obtenerActual: jest.fn().mockResolvedValue({ id: 9 }) };
    bitacoraService = { registrar: jest.fn().mockResolvedValue({}) };
    // Solo se invoca con formas de pago que no son efectivo.
    recurrente = {
      crearCheckout: jest.fn().mockResolvedValue({
        id: 'ch_prueba',
        status: 'unpaid',
        checkout_url: 'https://app.recurrente.com/checkout-session/ch_prueba',
      }),
      consultarCheckout: jest.fn(),
    };
    mailService = { enviarEnlacePago: jest.fn().mockResolvedValue(undefined) };

    jest
      .spyOn(BitacoraService, 'registrarEnTransaccion')
      .mockResolvedValue({} as any);

    const modulo: TestingModule = await Test.createTestingModule({
      providers: [
        TicketsService,
        { provide: PrismaService, useValue: prisma },
        { provide: CajasService, useValue: cajasService },
        { provide: BitacoraService, useValue: bitacoraService },
        { provide: RecurrenteService, useValue: recurrente },
        { provide: MailService, useValue: mailService },
      ],
    }).compile();

    service = modulo.get<TicketsService>(TicketsService);
  });

  afterEach(() => jest.restoreAllMocks());

  const dtoBase = (extra: any = {}) => ({
    nombreGrupo: 'QA-TEST-Familia',
    idAtraccion: ATRACCION.id,
    idOrigen: NACIONAL.id,
    idTipoRecorrido: RECORRIDO.id,
    idOpcionPago: EFECTIVO.id,
    cantidades: [{ idTipoVisitante: ADULTO.id, cantidad: 2 }],
    ...extra,
  });

  describe('cálculo de precios', () => {
    it('calcula 2 adultos + 3 niños nacionales = Q70', async () => {
      const res = await service.emitir(
        dtoBase({
          cantidades: [
            { idTipoVisitante: ADULTO.id, cantidad: 2 },
            { idTipoVisitante: NINO.id, cantidad: 3 },
          ],
        }),
        EJECUTOR,
      );

      expect(res.montoVisitantes).toBe('70'); // 2*20 + 3*10
      expect(res.tickets[0].cantidadPersonas).toBe(5);
    });

    it('aplica la tarifa de extranjero (2 adultos = Q50)', async () => {
      tx.origenVisitante.findUnique.mockResolvedValue(EXTRANJERO);

      const res = await service.emitir(
        dtoBase({ idOrigen: EXTRANJERO.id, idPais: 50 }),
        EJECUTOR,
      );

      expect(res.montoVisitantes).toBe('50');
    });

    it('cobra Q0 por el niño menor de 7 años sin consultar tarifa', async () => {
      const res = await service.emitir(
        dtoBase({
          cantidades: [
            { idTipoVisitante: ADULTO.id, cantidad: 1 },
            { idTipoVisitante: NINO_MENOR.id, cantidad: 4 },
          ],
        }),
        EJECUTOR,
      );

      expect(res.montoVisitantes).toBe('20'); // solo el adulto
      expect(res.tickets[0].cantidadPersonas).toBe(5);
    });

    it('guarda el precio unitario como snapshot en el desglose', async () => {
      await service.emitir(dtoBase(), EJECUTOR);

      const data = tx.ticket.create.mock.calls[0][0].data;
      const detalle = data.visitantePorTickets.create[0];
      expect(detalle.precioUnitario.toString()).toBe('20');
      expect(detalle.subtotal.toString()).toBe('40');
    });

    it('rechaza la venta si no hay tarifa vigente para la combinación', async () => {
      tx.tarifa.findFirst.mockResolvedValue(null);

      await expect(service.emitir(dtoBase(), EJECUTOR)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  describe('pago con tarjeta', () => {
    const TARJETA = {
      id: 2,
      nombre: 'Tarjeta',
      esEfectivo: false,
      anulado: false,
    };

    beforeEach(() => {
      tx.opcionPago.findUnique.mockResolvedValue(TARJETA);
    });

    it('genera el link de pago y deja el cobro PENDIENTE', async () => {
      const res = await service.emitir(
        dtoBase({ idOpcionPago: TARJETA.id }),
        EJECUTOR,
      );

      const pago = tx.ticket.create.mock.calls[0][0].data.ticketPagos.create;
      expect(pago.estadoPago).toBe('PENDIENTE');
      expect(pago.idPagoPasarela).toBe('ch_prueba');
      expect(pago.checkoutUrl).toContain('checkout-session');
      expect(pago.fechaPago).toBeUndefined();
      expect(res.tickets[0].estadoPago).toBe('Pago pendiente');
    });

    it('envía el monto a la pasarela en centavos', async () => {
      await service.emitir(dtoBase({ idOpcionPago: TARJETA.id }), EJECUTOR);

      // 2 adultos x Q20 = Q40 -> 4000 centavos
      expect(recurrente.crearCheckout).toHaveBeenCalledWith(
        expect.objectContaining({ montoEnCentavos: 4000 }),
      );
    });

    it('no registra la venta si la pasarela falla', async () => {
      recurrente.crearCheckout.mockRejectedValue(new Error('pasarela caída'));

      await expect(
        service.emitir(dtoBase({ idOpcionPago: TARJETA.id }), EJECUTOR),
      ).rejects.toThrow();

      expect(tx.ticket.create).not.toHaveBeenCalled();
    });

    it('con monto cero (solo gratuitos) no pide link y queda PAGADO', async () => {
      tx.tarifa.findFirst.mockResolvedValue({ precio: 0 });

      const res = await service.emitir(
        dtoBase({ idOpcionPago: TARJETA.id }),
        EJECUTOR,
      );

      expect(recurrente.crearCheckout).not.toHaveBeenCalled();
      const pago = tx.ticket.create.mock.calls[0][0].data.ticketPagos.create;
      expect(pago.estadoPago).toBe('PAGADO');
      expect(pago.checkoutUrl).toBeUndefined();
      expect(res.tickets[0].estadoPago).toBe('PAGADO');
    });

    it('el efectivo no toca la pasarela y queda PAGADO al instante', async () => {
      tx.opcionPago.findUnique.mockResolvedValue(EFECTIVO);

      const res = await service.emitir(dtoBase(), EJECUTOR);

      expect(recurrente.crearCheckout).not.toHaveBeenCalled();
      const pago = tx.ticket.create.mock.calls[0][0].data.ticketPagos.create;
      expect(pago.estadoPago).toBe('PAGADO');
      expect(pago.fechaPago).toBeDefined();
      expect(res.tickets[0].estadoPago).toBe('PAGADO');
    });

    /**
     * Antes 'no pendiente' se presentaba como PAGADO, asi que un cobro que se cayo
     * se anunciaba como cobrado en la ficha del ticket y en el PDF.
     */
    it('un cobro cancelado se presenta como no confirmado, no como pagado', () => {
      const presentado = (service as any).formatearTicket({
        id: 1,
        numeroTicket: 'TCK-2026-000001',
        qrFirma: 'firma',
        anulado: false,
        ticketPagos: [{ anulado: false, estadoPago: 'CANCELADO' }],
      });

      expect(presentado.estadoPago).toBe('Pago no confirmado');
    });

    it('un ticket anulado sigue diciendo CANCELADO', () => {
      const presentado = (service as any).formatearTicket({
        id: 1,
        numeroTicket: 'TCK-2026-000001',
        qrFirma: 'firma',
        anulado: true,
        ticketPagos: [{ anulado: true, estadoPago: 'CANCELADO' }],
      });

      expect(presentado.estadoPago).toBe('CANCELADO');
    });
  });

  describe('reglas de negocio', () => {
    it('exige país cuando el origen es extranjero', async () => {
      tx.origenVisitante.findUnique.mockResolvedValue(EXTRANJERO);

      await expect(
        service.emitir(dtoBase({ idOrigen: EXTRANJERO.id }), EJECUTOR),
      ).rejects.toThrow(BadRequestException);
    });

    it('ignora el país cuando el origen es nacional', async () => {
      await service.emitir(dtoBase({ idPais: 50 }), EJECUTOR);

      expect(tx.ticket.create.mock.calls[0][0].data.idPais).toBeNull();
    });

    it('rechaza centro educativo para visitantes extranjeros', async () => {
      tx.origenVisitante.findUnique.mockResolvedValue(EXTRANJERO);

      await expect(
        service.emitir(
          dtoBase({
            idOrigen: EXTRANJERO.id,
            idPais: 50,
            cantidades: [{ idTipoVisitante: CENTRO_EDUCATIVO.id, cantidad: 1 }],
          }),
          EJECUTOR,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rechaza emitir un ticket sin personas', async () => {
      await expect(
        service.emitir(
          dtoBase({
            cantidades: [{ idTipoVisitante: ADULTO.id, cantidad: 0 }],
          }),
          EJECUTOR,
        ),
      ).rejects.toThrow(BadRequestException);
    });

    it('rechaza emitir si no hay caja abierta', async () => {
      cajasService.obtenerActual.mockResolvedValue(null);

      await expect(service.emitir(dtoBase(), EJECUTOR)).rejects.toThrow(
        BadRequestException,
      );
      expect(tx.ticket.create).not.toHaveBeenCalled();
    });

    it('rechaza emitir si la caja se cerró dentro de la transacción', async () => {
      tx.aperturaCaja.findUnique.mockResolvedValue({
        id: 9,
        anulado: false,
        estado: { nombre: 'Cerrada' },
      });

      await expect(service.emitir(dtoBase(), EJECUTOR)).rejects.toThrow(
        BadRequestException,
      );
      expect(tx.ticket.create).not.toHaveBeenCalled();
    });
  });

  describe('guía acompañante', () => {
    it('emite un solo ticket cuando el guía tiene carnet', async () => {
      tx.guia.findUnique.mockResolvedValue({
        id: 7,
        nombre: 'Juan Tecún',
        tieneCarnet: true,
        anulado: false,
      });

      const res = await service.emitir(
        dtoBase({ guia: { modo: 'existente', idGuia: 7 } }),
        EJECUTOR,
      );

      expect(res.tickets).toHaveLength(1);
      expect(res.montoGuia).toBeNull();
      expect(res.montoTotalGeneral).toBe('40');
    });

    it('emite un segundo ticket de Q15 cuando el guía no tiene carnet', async () => {
      tx.guia.findUnique.mockResolvedValue({
        id: 8,
        nombre: "Pedro Ak'abal",
        tieneCarnet: false,
        anulado: false,
      });

      const res = await service.emitir(
        dtoBase({ guia: { modo: 'existente', idGuia: 8 } }),
        EJECUTOR,
      );

      expect(res.tickets).toHaveLength(2);
      expect(res.tickets[1].tipoTicket).toBe('GUIA');
      expect(res.tickets[1].cantidadPersonas).toBe(1);
      expect(res.montoGuia).toBe('15');
      expect(res.montoTotalGeneral).toBe('55'); // 40 visitantes + 15 guía
    });

    it('permite forma de pago distinta para el ticket del guía', async () => {
      tx.guia.findUnique.mockResolvedValue({
        id: 8,
        nombre: 'X',
        tieneCarnet: false,
        anulado: false,
      });
      const tarjeta = {
        id: 2,
        nombre: 'Tarjeta',
        esEfectivo: false,
        anulado: false,
      };
      tx.opcionPago.findUnique.mockImplementation(({ where }: any) =>
        Promise.resolve(where.id === 2 ? tarjeta : EFECTIVO),
      );

      await service.emitir(
        dtoBase({
          guia: { modo: 'existente', idGuia: 8, idOpcionPagoGuia: 2 },
        }),
        EJECUTOR,
      );

      const dataGuia = tx.ticket.create.mock.calls[1][0].data;
      expect(dataGuia.ticketPagos.create.idOpcionPago).toBe(2);
    });

    it('registra en el catálogo al guía nuevo', async () => {
      tx.guia.create.mockResolvedValue({
        id: 20,
        nombre: 'Guía Nuevo',
        tieneCarnet: false,
      });

      await service.emitir(
        dtoBase({
          guia: { modo: 'nuevo', nombre: 'Guía Nuevo', tieneCarnet: false },
        }),
        EJECUTOR,
      );

      expect(tx.guia.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            nombre: 'Guía Nuevo',
            tieneCarnet: false,
          }),
        }),
      );
    });

    it('rechaza con 409 un guía nuevo cuyo nombre ya existe', async () => {
      tx.guia.findFirst.mockResolvedValue({
        id: 99,
        nombre: 'Carlos Garcia',
        anulado: false,
      });

      await expect(
        service.emitir(
          dtoBase({
            guia: {
              modo: 'nuevo',
              nombre: 'Carlos Garcia',
              tieneCarnet: false,
            },
          }),
          EJECUTOR,
        ),
      ).rejects.toThrow(ConflictException);

      expect(tx.guia.create).not.toHaveBeenCalled();
      expect(tx.ticket.create).not.toHaveBeenCalled();
    });

    it('exige número de carnet cuando el guía nuevo dice tenerlo', async () => {
      await expect(
        service.emitir(
          dtoBase({
            guia: { modo: 'nuevo', nombre: 'Sin número', tieneCarnet: true },
          }),
          EJECUTOR,
        ),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('folio y QR', () => {
    it('en las cuevas usa la serie de origen y recorrido (NRC-0001)', async () => {
      const res = await service.emitir(dtoBase(), EJECUTOR);

      expect(typeof res.tickets[0].numeroTicket).toBe('string');
      expect(res.tickets[0].numeroTicket).toBe('NRC-0001');
      expect(tx.correlativo.upsert.mock.calls[0][0].where).toEqual({
        serie_anio: { serie: 'NRC', anio: 0 },
      });
    });

    it('extranjero en recorrido largo numera en ERL', async () => {
      tx.origenVisitante.findUnique.mockResolvedValue(EXTRANJERO);
      tx.tipoRecorrido.findUnique.mockResolvedValue({
        ...RECORRIDO,
        id: 2,
        codigo: 'largo',
      });
      const res = await service.emitir(dtoBase({ idPais: 1 }), EJECUTOR);
      expect(res.tickets[0].numeroTicket).toBe('ERL-0001');
    });

    it('fuera de las cuevas ignora el recorrido y usa la serie TCK', async () => {
      const anio = new Date().getFullYear();
      tx.atraccion.findUnique.mockResolvedValue({
        ...ATRACCION,
        id: 2,
        codigo: 'mariposario',
        nombre: 'Biblioteca Ambiental',
      });
      const res = await service.emitir(
        dtoBase({ idTipoRecorrido: undefined }),
        EJECUTOR,
      );
      expect(res.tickets[0].numeroTicket).toBe(`TCK-${anio}-000001`);
      expect(tx.ticket.create.mock.calls[0][0].data.idTipoRecorrido).toBeNull();
    });

    it('en las cuevas exige el recorrido', async () => {
      await expect(
        service.emitir(dtoBase({ idTipoRecorrido: undefined }), EJECUTOR),
      ).rejects.toThrow(BadRequestException);
    });

    it('no repite folio entre los dos tickets de una misma emisión', async () => {
      tx.guia.findUnique.mockResolvedValue({
        id: 8,
        nombre: 'X',
        tieneCarnet: false,
        anulado: false,
      });

      const res = await service.emitir(
        dtoBase({ guia: { modo: 'existente', idGuia: 8 } }),
        EJECUTOR,
      );

      expect(res.tickets[0].numeroTicket).not.toBe(res.tickets[1].numeroTicket);
    });

    it('firma el QR con el folio del propio ticket', async () => {
      const res = await service.emitir(dtoBase(), EJECUTOR);
      const ticket = res.tickets[0];

      expect(ticket.qrFirma).toBe(firmarNumeroTicket(ticket.numeroTicket));
      expect(JSON.parse(ticket.qr)).toEqual({
        numeroTicket: ticket.numeroTicket,
        firma: ticket.qrFirma,
      });
    });
  });

  describe('buscarPorQr', () => {
    it('un pase de taquilla se busca por lo que imprimió esa taquilla', async () => {
      prisma.ticket.findFirst.mockResolvedValue({ id: 10 });
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 10 } as any);

      await service.buscarPorQr('ERC-0005', 'disp-1');

      expect(prisma.ticket.findFirst.mock.calls[0][0].where).toEqual({
        folioDispositivo: 'ERC-0005',
        dispositivoTaquilla: { idDispositivo: 'disp-1' },
      });
      expect(service.findOne).toHaveBeenCalledWith(10);
    });

    it('un pase del servidor se busca por su número oficial', async () => {
      prisma.ticket.findFirst.mockResolvedValue({ id: 11 });
      jest.spyOn(service, 'findOne').mockResolvedValue({ id: 11 } as any);

      await service.buscarPorQr('NRC-0003');

      expect(prisma.ticket.findFirst.mock.calls[0][0].where).toEqual({
        numeroTicket: 'NRC-0003',
      });
    });

    it('responde 404 si el QR no corresponde a ningún ticket', async () => {
      prisma.ticket.findFirst.mockResolvedValue(null);
      await expect(service.buscarPorQr('ERC-0099', 'disp-1')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('validar (control de acceso)', () => {
    const NUMERO = 'TCK-2026-000001';
    const FIRMA = firmarNumeroTicket(NUMERO);

    it('rechaza una firma alterada', async () => {
      await expect(
        service.validar(
          { numeroTicket: NUMERO, firma: 'firma-falsa' },
          EJECUTOR,
        ),
      ).rejects.toThrow(UnauthorizedException);
      expect(prisma.ticket.findFirst).not.toHaveBeenCalled();
    });

    it('un pase del servidor se busca por su número oficial', async () => {
      prisma.ticket.findFirst.mockResolvedValue(null);
      await service
        .validar({ numeroTicket: NUMERO, firma: FIRMA }, EJECUTOR)
        .catch(() => undefined);

      expect(prisma.ticket.findFirst.mock.calls[0][0].where).toEqual({
        numeroTicket: NUMERO,
      });
    });

    it('rechaza un ticket inexistente', async () => {
      prisma.ticket.findFirst.mockResolvedValue(null);

      await expect(
        service.validar({ numeroTicket: NUMERO, firma: FIRMA }, EJECUTOR),
      ).rejects.toThrow(NotFoundException);
    });

    it('rechaza un ticket anulado', async () => {
      prisma.ticket.findFirst.mockResolvedValue({
        id: 1,
        anulado: true,
        fechaUso: null,
      });

      await expect(
        service.validar({ numeroTicket: NUMERO, firma: FIRMA }, EJECUTOR),
      ).rejects.toThrow(ConflictException);
    });

    it('acepta el primer uso y lo sella', async () => {
      prisma.ticket.findFirst.mockResolvedValue({
        id: 1,
        anulado: false,
        fechaUso: null,
        // Todo ticket nace con su fila de pago: el efectivo y la subida sin
        // conexion la crean en PAGADO, la tarjeta en PENDIENTE. Un ticket sin
        // ninguna es un estado que la emision no puede producir.
        ticketPagos: [{ anulado: false, estadoPago: 'PAGADO' }],
      });
      prisma.ticket.update.mockResolvedValue({ id: 1, fechaUso: new Date() });

      const res = await service.validar(
        { numeroTicket: NUMERO, firma: FIRMA },
        EJECUTOR,
      );

      expect(res.valido).toBe(true);
      expect(prisma.ticket.update).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ idUsuarioUso: EJECUTOR.id }),
        }),
      );
    });

    // El QR existe desde que se genera el link: sin esto se entraría sin pagar.
    it('rechaza el ingreso si el pago con tarjeta sigue pendiente', async () => {
      prisma.ticket.findFirst.mockResolvedValue({
        id: 1,
        anulado: false,
        fechaUso: null,
        ticketPagos: [{ anulado: false, estadoPago: 'PENDIENTE' }],
      });

      await expect(
        service.validar({ numeroTicket: NUMERO, firma: FIRMA }, EJECUTOR),
      ).rejects.toThrow(ConflictException);
      expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('permite el ingreso cuando el pago ya fue confirmado', async () => {
      prisma.ticket.findFirst.mockResolvedValue({
        id: 1,
        anulado: false,
        fechaUso: null,
        ticketPagos: [{ anulado: false, estadoPago: 'PAGADO' }],
      });
      prisma.ticket.update.mockResolvedValue({ id: 1, fechaUso: new Date() });

      const res = await service.validar(
        { numeroTicket: NUMERO, firma: FIRMA },
        EJECUTOR,
      );
      expect(res.valido).toBe(true);
    });

    /**
     * El agujero que abrio el webhook: antes la puerta solo buscaba un pago
     * PENDIENTE, asi que un cobro cancelado salia de la condicion y el pase abria
     * la entrada sin haberse pagado nunca.
     */
    it('rechaza el ingreso si el cobro se cancelo', async () => {
      prisma.ticket.findFirst.mockResolvedValue({
        id: 1,
        anulado: false,
        fechaUso: null,
        ticketPagos: [{ anulado: false, estadoPago: 'CANCELADO' }],
      });

      await expect(
        service.validar({ numeroTicket: NUMERO, firma: FIRMA }, EJECUTOR),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ codigo: 'PAGO_NO_CONFIRMADO' }),
      });
      expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('rechaza un ticket sin ninguna fila de pago', async () => {
      prisma.ticket.findFirst.mockResolvedValue({
        id: 1,
        anulado: false,
        fechaUso: null,
        ticketPagos: [],
      });

      await expect(
        service.validar({ numeroTicket: NUMERO, firma: FIRMA }, EJECUTOR),
      ).rejects.toThrow(ConflictException);
      expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('rechaza si uno de los pagos del pase no esta confirmado', async () => {
      prisma.ticket.findFirst.mockResolvedValue({
        id: 1,
        anulado: false,
        fechaUso: null,
        ticketPagos: [
          { anulado: false, estadoPago: 'PAGADO' },
          { anulado: false, estadoPago: 'CANCELADO' },
        ],
      });

      await expect(
        service.validar({ numeroTicket: NUMERO, firma: FIRMA }, EJECUTOR),
      ).rejects.toThrow(ConflictException);
    });

    it('un pago anulado no bloquea si queda otro confirmado', async () => {
      prisma.ticket.findFirst.mockResolvedValue({
        id: 1,
        anulado: false,
        fechaUso: null,
        ticketPagos: [
          { anulado: true, estadoPago: 'PENDIENTE' },
          { anulado: false, estadoPago: 'PAGADO' },
        ],
      });
      prisma.ticket.update.mockResolvedValue({ id: 1, fechaUso: new Date() });

      const res = await service.validar(
        { numeroTicket: NUMERO, firma: FIRMA },
        EJECUTOR,
      );
      expect(res.valido).toBe(true);
    });

    // El codigo lo pinta distinto la pantalla de la puerta: cambiarlo romperia al
    // cliente, asi que el caso pendiente conserva PAGO_PENDIENTE.
    it('conserva el codigo PAGO_PENDIENTE para el pago pendiente', async () => {
      prisma.ticket.findFirst.mockResolvedValue({
        id: 1,
        anulado: false,
        fechaUso: null,
        ticketPagos: [{ anulado: false, estadoPago: 'PENDIENTE' }],
      });

      await expect(
        service.validar({ numeroTicket: NUMERO, firma: FIRMA }, EJECUTOR),
      ).rejects.toMatchObject({
        response: expect.objectContaining({ codigo: 'PAGO_PENDIENTE' }),
      });
    });

    /**
     * Una venta con guia sin carnet produce dos tickets y dos cobros aparte. Cada
     * pase se juzga con SUS pagos: fijarlo evita que alguien los una mas adelante
     * por grupo de emision y acople la entrada del visitante a la del guia.
     */
    it('solo mira los pagos del ticket consultado', async () => {
      prisma.ticket.findFirst.mockResolvedValue({
        id: 1,
        anulado: false,
        fechaUso: null,
        idGrupoEmision: 9,
        ticketPagos: [{ anulado: false, estadoPago: 'PAGADO' }],
      });
      prisma.ticket.update.mockResolvedValue({ id: 1, fechaUso: new Date() });

      const res = await service.validar(
        { numeroTicket: NUMERO, firma: FIRMA },
        EJECUTOR,
      );

      expect(res.valido).toBe(true);
      // No se consultan los demas tickets del grupo para decidir.
      expect(prisma.ticket.findMany).not.toHaveBeenCalled();
    });

    it('rechaza el reingreso de un ticket ya usado', async () => {
      prisma.ticket.findFirst.mockResolvedValue({
        id: 1,
        anulado: false,
        fechaUso: new Date('2026-08-13T10:00:00Z'),
      });

      await expect(
        service.validar({ numeroTicket: NUMERO, firma: FIRMA }, EJECUTOR),
      ).rejects.toThrow(ConflictException);
      expect(prisma.ticket.update).not.toHaveBeenCalled();
    });

    it('deja rastro en bitácora de cada intento rechazado', async () => {
      await expect(
        service.validar({ numeroTicket: NUMERO, firma: 'mala' }, EJECUTOR),
      ).rejects.toThrow(UnauthorizedException);

      expect(bitacoraService.registrar).toHaveBeenCalledWith(
        expect.objectContaining({
          accion: 'VALIDAR_TICKET',
          modulo: 'Tickets',
        }),
      );
    });
  });

  describe('anular', () => {
    it('anula el ticket y sus pagos para que salgan del arqueo', async () => {
      tx.ticket.findUnique.mockResolvedValue({
        id: 5,
        numeroTicket: 'TCK-2026-000005',
        anulado: false,
        idAperturaCaja: 9,
      });
      tx.ticket.update.mockResolvedValue({
        id: 5,
        numeroTicket: 'TCK-2026-000005',
        anulado: true,
      });

      await service.anular(5, EJECUTOR);

      expect(tx.ticketPago.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ anulado: true }),
        }),
      );
    });

    it('rechaza anular un ticket ya anulado', async () => {
      tx.ticket.findUnique.mockResolvedValue({
        id: 5,
        numeroTicket: 'TCK-2026-000005',
        anulado: true,
        idAperturaCaja: 9,
      });

      await expect(service.anular(5, EJECUTOR)).rejects.toThrow(
        BadRequestException,
      );
    });
  });

  /**
   * El enlace no viaja en la petición: sale del pago guardado. Estas pruebas
   * vigilan que no se pueda mandar un correo cuando no hay nada que cobrar.
   */
  describe('enviarEnlacePago', () => {
    const ticketConEnlace = (extra: any = {}) => ({
      id: 7,
      numeroTicket: 'TCK-2026-000007',
      nombre: 'Manuel Castellanos',
      montoTotal: '75.0000',
      anulado: false,
      atraccion: { nombre: 'Cuevas Actun Kan' },
      ticketPagos: [
        {
          anulado: false,
          estadoPago: 'PENDIENTE',
          checkoutUrl: 'https://app.recurrente.com/checkout-session/ch_prueba',
        },
      ],
      ...extra,
    });

    beforeEach(() => {
      jest
        .spyOn(BitacoraService, 'registrarEnTransaccion')
        .mockResolvedValue({} as any);
    });

    it('envía el enlace guardado, no uno que venga de fuera', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(ticketConEnlace());

      const salida = await service.enviarEnlacePago(
        7,
        'cliente@correo.com',
        EJECUTOR,
      );

      expect(mailService.enviarEnlacePago).toHaveBeenCalledWith(
        expect.objectContaining({
          correo: 'cliente@correo.com',
          numeroTicket: 'TCK-2026-000007',
          montoTotal: 'Q75.00',
          atraccion: 'Cuevas Actun Kan',
          checkoutUrl: 'https://app.recurrente.com/checkout-session/ch_prueba',
        }),
      );
      expect(salida.correo).toBe('cliente@correo.com');
    });

    it('rechaza un ticket anulado: su enlace ya no sirve', async () => {
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValue(ticketConEnlace({ anulado: true }));

      await expect(
        service.enviarEnlacePago(7, 'cliente@correo.com', EJECUTOR),
      ).rejects.toThrow(/anulado/i);
      expect(mailService.enviarEnlacePago).not.toHaveBeenCalled();
    });

    it('rechaza un ticket ya pagado: no hay enlace que mandar', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(
        ticketConEnlace({
          ticketPagos: [
            { anulado: false, estadoPago: 'PAGADO', checkoutUrl: null },
          ],
        }),
      );

      await expect(
        service.enviarEnlacePago(7, 'cliente@correo.com', EJECUTOR),
      ).rejects.toThrow(/ya está pagado/i);
      expect(mailService.enviarEnlacePago).not.toHaveBeenCalled();
    });

    it('rechaza un ticket en efectivo, que nunca tuvo enlace', async () => {
      jest
        .spyOn(service, 'findOne')
        .mockResolvedValue(ticketConEnlace({ ticketPagos: [] }));

      await expect(
        service.enviarEnlacePago(7, 'cliente@correo.com', EJECUTOR),
      ).rejects.toThrow(/no tiene un enlace de pago pendiente/i);
    });

    it('deja constancia en bitácora de a qué dirección salió', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(ticketConEnlace());

      await service.enviarEnlacePago(7, 'cliente@correo.com', EJECUTOR);

      expect(BitacoraService.registrarEnTransaccion).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          accion: 'ENVIAR_ENLACE_PAGO',
          descripcion: expect.stringContaining('cliente@correo.com'),
        }),
      );
    });

    it('propaga el fallo del envío en vez de decir que se mandó', async () => {
      jest.spyOn(service, 'findOne').mockResolvedValue(ticketConEnlace());
      mailService.enviarEnlacePago.mockRejectedValue(new Error('SMTP caído'));

      await expect(
        service.enviarEnlacePago(7, 'cliente@correo.com', EJECUTOR),
      ).rejects.toThrow('SMTP caído');
    });
  });

  describe('findOne y findAll', () => {
    it('findOne retorna estadoPago: "Pago pendiente" si tiene pago no confirmado', async () => {
      prisma.ticket.findUnique.mockResolvedValue({
        id: 10,
        numeroTicket: 'TCK-2026-000010',
        qrFirma: 'firma10',
        anulado: false,
        ticketPagos: [{ anulado: false, estadoPago: 'PENDIENTE' }],
      });

      const res = await service.findOne(10);
      expect(res.estadoPago).toBe('Pago pendiente');
      expect(res.qr).toBeDefined();
    });

    it('findOne retorna estadoPago: "PAGADO" si el pago está confirmado', async () => {
      prisma.ticket.findUnique.mockResolvedValue({
        id: 10,
        numeroTicket: 'TCK-2026-000010',
        qrFirma: 'firma10',
        anulado: false,
        ticketPagos: [{ anulado: false, estadoPago: 'PAGADO' }],
      });

      const res = await service.findOne(10);
      expect(res.estadoPago).toBe('PAGADO');
    });

    it('findAll mapea estadoPago en cada ticket', async () => {
      prisma.ticket.findMany.mockResolvedValue([
        {
          id: 1,
          numeroTicket: 'TCK-2026-000001',
          qrFirma: 'firma1',
          anulado: false,
          ticketPagos: [{ anulado: false, estadoPago: 'PENDIENTE' }],
        },
        {
          id: 2,
          numeroTicket: 'TCK-2026-000002',
          qrFirma: 'firma2',
          anulado: false,
          ticketPagos: [{ anulado: false, estadoPago: 'PAGADO' }],
        },
      ]);
      prisma.ticket.count.mockResolvedValue(2);
      // Dos agregados: vigentes y anulados.
      prisma.ticket.aggregate.mockResolvedValue({
        _sum: { montoTotal: 100, cantidadPersonas: 4 },
        _count: { _all: 2 },
      });

      const res = await service.findAll({});
      expect(res.datos[0].estadoPago).toBe('Pago pendiente');
      expect(res.datos[1].estadoPago).toBe('PAGADO');
    });
  });

  /**
   * Un ticket anulado no cobró nada ni dejó entrar a nadie, y ya salió del arqueo
   * de su caja. Si las métricas lo sumaran, bastaría pedir `incluirAnulados=true`
   * para ver una recaudación que no existe.
   */
  describe('findAll: la recaudación nunca cuenta tickets anulados', () => {
    const prepararAgregados = (vigentes: any, anulados: any) => {
      prisma.ticket.findMany.mockResolvedValue([]);
      prisma.ticket.count.mockResolvedValue(vigentes.count + anulados.count);
      prisma.ticket.aggregate
        .mockResolvedValueOnce({
          _sum: {
            montoTotal: vigentes.monto,
            cantidadPersonas: vigentes.personas,
          },
          _count: { _all: vigentes.count },
        })
        .mockResolvedValueOnce({
          _sum: { montoTotal: anulados.monto },
          _count: { _all: anulados.count },
        });
    };

    const whereDe = (llamada: number) =>
      prisma.ticket.aggregate.mock.calls[llamada][0].where;

    it('suma solo los vigentes aunque el listado incluya anulados', async () => {
      prepararAgregados(
        { monto: 400, personas: 10, count: 4 },
        { monto: 250, count: 2 },
      );

      const res = await service.findAll({ incluirAnulados: 'true' });

      expect(res.metricas.montoRecaudado).toBe('400');
      expect(res.metricas.ticketsVigentes).toBe(4);
    });

    // Los visitantes de un ticket anulado no entraron con ese ticket.
    it('tampoco cuenta a sus personas', async () => {
      prepararAgregados(
        { monto: 400, personas: 10, count: 4 },
        { monto: 250, count: 2 },
      );

      const res = await service.findAll({ incluirAnulados: 'true' });

      expect(res.metricas.totalPersonas).toBe(10);
      expect(whereDe(0).anulado).toBe(false);
    });

    it('expone lo anulado por separado', async () => {
      prepararAgregados(
        { monto: 400, personas: 10, count: 4 },
        { monto: 250, count: 2 },
      );

      const res = await service.findAll({ incluirAnulados: 'true' });

      expect(res.metricas.ticketsAnulados).toBe(2);
      expect(res.metricas.montoAnulado).toBe('250');
      expect(whereDe(1).anulado).toBe(true);
    });

    it('totalTickets sigue cuadrando con la paginación', async () => {
      prepararAgregados(
        { monto: 400, personas: 10, count: 4 },
        { monto: 250, count: 2 },
      );

      const res = await service.findAll({ incluirAnulados: 'true' });

      expect(res.metricas.totalTickets).toBe(res.total);
      expect(res.total).toBe(6);
    });
  });

  describe('paginación', () => {
    const args = () => prisma.ticket.findMany.mock.calls[0][0];

    beforeEach(() => {
      prisma.ticket.findMany.mockResolvedValue([]);
      prisma.ticket.count.mockResolvedValue(0);
      prisma.ticket.aggregate.mockResolvedValue({
        _sum: { montoTotal: 0, cantidadPersonas: 0 },
        _count: { _all: 0 },
      });
    });

    it('reparte de 20 en 20 por defecto', async () => {
      const res = await service.findAll({});

      expect(res.limite).toBe(20);
      expect(args().take).toBe(20);
    });

    it('traduce página y límite a skip/take', async () => {
      await service.findAll({ pagina: 4, limite: 25 });

      expect(args()).toMatchObject({ skip: 75, take: 25 });
    });

    it('recorta un límite fuera de rango al tope', async () => {
      const res = await service.findAll({ limite: 5000 });

      expect(res.limite).toBe(200);
    });

    // El folio es texto y su orden alfabético no es el cronológico; el desempate
    // por id cierra el orden cuando dos ventas comparten `fechaCreacion`.
    it('ordena por fecha con desempate por id', async () => {
      await service.findAll({});

      expect(args().orderBy).toEqual([
        { fechaCreacion: 'desc' },
        { id: 'desc' },
      ]);
    });
  });
});
