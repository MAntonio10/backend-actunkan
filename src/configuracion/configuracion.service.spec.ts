import { BadRequestException, NotFoundException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { ConfiguracionService } from './configuracion.service';

describe('ConfiguracionService.fijarCorrelativo', () => {
  let tx: any;
  let service: ConfiguracionService;

  beforeEach(() => {
    tx = {
      correlativo: { findUnique: jest.fn(), upsert: jest.fn() },
      usuario: { findUnique: jest.fn().mockResolvedValue(null) },
      bitacora: { create: jest.fn() },
    };
    const prisma: any = { $transaction: (fn: any) => fn(tx) };
    service = new ConfiguracionService(prisma, {} as any);
  });

  it('deja el contador en inicio - 1 para que el próximo salga con ese número', async () => {
    tx.correlativo.findUnique.mockResolvedValue({ ultimoNumero: 4 });
    const res = await service.fijarCorrelativo({ serie: 'NRC', inicio: 100 });
    expect(res.siguiente).toBe(100);
    expect(tx.correlativo.upsert.mock.calls[0][0].update).toEqual({ ultimoNumero: 99 });
  });

  it('rechaza un número ya emitido o menor', async () => {
    tx.correlativo.findUnique.mockResolvedValue({ ultimoNumero: 99 });
    await expect(
      service.fijarCorrelativo({ serie: 'NRC', inicio: 99 }),
    ).rejects.toThrow(BadRequestException);
    await expect(
      service.fijarCorrelativo({ serie: 'NRC', inicio: 50 }),
    ).rejects.toThrow(BadRequestException);
    expect(tx.correlativo.upsert).not.toHaveBeenCalled();
  });

  it('acepta cualquier inicio en una serie que aún no emite', async () => {
    tx.correlativo.findUnique.mockResolvedValue(null);
    const res = await service.fijarCorrelativo({ serie: 'ERL', inicio: 1 });
    expect(res.siguiente).toBe(1);
  });
});

describe('ConfiguracionService.cambiarContrasena', () => {
  const usuario = {
    id: 4,
    nombre: 'Carlos',
    correo: 'carlos@test.com',
    anulado: false,
  };
  let prisma: any;
  let sesiones: any;
  let service: ConfiguracionService;

  beforeEach(() => {
    prisma = {
      usuario: {
        findUnique: jest.fn().mockResolvedValue(usuario),
        update: jest.fn(),
      },
      bitacora: { create: jest.fn() },
      $transaction: (fn: any) => fn(prisma),
    };
    sesiones = { revocarTodas: jest.fn().mockResolvedValue({ revocadas: 2 }) };
    service = new ConfiguracionService(prisma, sesiones);
  });

  it('guarda la contraseña cifrada, invalida el código por correo y cierra las sesiones', async () => {
    const res = await service.cambiarContrasena(
      4,
      { contrasena: 'nueva-clave' },
      { id: 1 },
    );

    const { data, where } = prisma.usuario.update.mock.calls[0][0];
    expect(where).toEqual({ id: 4 });
    expect(await bcrypt.compare('nueva-clave', data.contrasena)).toBe(true);
    expect(data.codigoRestablecimiento).toBeNull();
    expect(sesiones.revocarTodas).toHaveBeenCalledWith(4, expect.any(String));
    expect(res).toEqual({ id: 4, sesionesCerradas: 2 });
  });

  it('permite cambiar la propia y deja rastro en la bitácora sin la contraseña', async () => {
    await service.cambiarContrasena(
      4,
      { contrasena: 'nueva-clave' },
      { id: 4 },
    );

    const registro = JSON.stringify(prisma.bitacora.create.mock.calls[0][0]);
    expect(registro).toContain('su propia contraseña');
    expect(registro).not.toContain('nueva-clave');
  });

  it('rechaza un usuario inexistente o anulado sin tocar nada', async () => {
    prisma.usuario.findUnique.mockResolvedValueOnce(null);
    await expect(
      service.cambiarContrasena(99, { contrasena: 'nueva-clave' }),
    ).rejects.toThrow(NotFoundException);

    prisma.usuario.findUnique.mockResolvedValueOnce({
      ...usuario,
      anulado: true,
    });
    await expect(
      service.cambiarContrasena(4, { contrasena: 'nueva-clave' }),
    ).rejects.toThrow(BadRequestException);

    expect(prisma.usuario.update).not.toHaveBeenCalled();
    expect(sesiones.revocarTodas).not.toHaveBeenCalled();
  });
});
