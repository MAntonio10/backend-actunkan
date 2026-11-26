import { BadRequestException } from '@nestjs/common';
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
    service = new ConfiguracionService(prisma);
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
