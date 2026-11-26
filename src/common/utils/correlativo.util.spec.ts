import {
  generarCorrelativoContinuo,
  MAX_ADELANTO_PROPUESTO,
} from './correlativo.util';

/** Tabla de correlativos en memoria, con la forma de `tx.correlativo`. */
function txCon(ultimoNumero: number | null) {
  let fila = ultimoNumero === null ? null : { ultimoNumero };
  return {
    correlativo: {
      findUnique: jest.fn(async () => fila),
      upsert: jest.fn(async ({ create, update }: any) => {
        if (!fila) fila = { ultimoNumero: create.ultimoNumero };
        else if (typeof update.ultimoNumero === 'number')
          fila = { ultimoNumero: update.ultimoNumero };
        else fila = { ultimoNumero: fila.ultimoNumero + 1 };
        return fila;
      }),
    },
  };
}

describe('generarCorrelativoContinuo con número propuesto', () => {
  it('sin propuesta da el siguiente', async () => {
    expect(await generarCorrelativoContinuo(txCon(4), 'ERC')).toBe('ERC-0005');
  });

  it('respeta el número que imprimió la taquilla si sigue libre', async () => {
    expect(await generarCorrelativoContinuo(txCon(4), 'ERC', 4, 5)).toBe(
      'ERC-0005',
    );
  });

  // Dos equipos imprimieron ERC-0005: el primero que llega se lo queda.
  it('si ya se usó, da el siguiente libre', async () => {
    const tx = txCon(4);
    expect(await generarCorrelativoContinuo(tx, 'ERC', 4, 5)).toBe('ERC-0005');
    expect(await generarCorrelativoContinuo(tx, 'ERC', 4, 5)).toBe('ERC-0006');
    // Y la siguiente venta en línea no repite ninguno de los dos.
    expect(await generarCorrelativoContinuo(tx, 'ERC')).toBe('ERC-0007');
  });

  // Respeta también el inicio fijado en Configuración: nunca un número menor.
  it('nunca da un número menor o igual al último emitido', async () => {
    expect(await generarCorrelativoContinuo(txCon(99), 'NRC', 4, 5)).toBe(
      'NRC-0100',
    );
  });

  it('no deja que una propuesta haga saltar la serie sin límite', async () => {
    const lejos = 4 + MAX_ADELANTO_PROPUESTO + 1;
    expect(await generarCorrelativoContinuo(txCon(4), 'ERC', 4, lejos)).toBe(
      'ERC-0005',
    );
  });
});
