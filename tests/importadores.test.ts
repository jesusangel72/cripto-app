import { describe, expect, it } from 'vitest';
import { fechaDesdeEpoch } from '../src/core/fechas';
import {
  ImportadorAda, ImportadorBtc, ImportadorEth, ImportadorTrx, tronHexABase58, unidadesDesdeMinimas, validaDireccion,
} from '../src/core/importadores';

const ADDR_ADA = 'addr1qxyz0000000000000000000000000000000000000000';
const ADDR_BTC = 'bc1qar0srrr7xfkvy5l643lydnw9re59gtzzwf5mdq';
const USDT_TRX = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t';

describe('Importadores', () => {
  it('convierte unidades mínimas sin perder precisión', () => {
    expect(unidadesDesdeMinimas('1234567890123456789', 18)).toBe(1.234567890123456789);
    expect(unidadesDesdeMinimas('5', 6)).toBe(0.000005);
    expect(unidadesDesdeMinimas('', 6)).toBe(0);
  });

  it('dirección TRON hex → Base58Check (mismo resultado que PHP)', async () => {
    expect(await tronHexABase58('41a614f803b6fd780986a42c78ec9c7f77e6ded13c')).toBe(USDT_TRX);
    expect(await tronHexABase58('410000000000000000000000000000000000000000')).toBe('T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb');
    expect(await tronHexABase58('zz')).toBe('');
  });

  it('BTC: flujo neto de la dirección', () => {
    const m = new ImportadorBtc().parseTx({
      txid: 'abc',
      status: { block_time: 1700000000 },
      vin: [{ prevout: { scriptpubkey_address: ADDR_BTC, value: 150000000 } }],
      vout: [{ scriptpubkey_address: 'otra', value: 100000000 }, { scriptpubkey_address: ADDR_BTC, value: 49990000 }],
    }, ADDR_BTC);
    expect(m).toEqual({ ref: 'btc:abc:out', fecha: fechaDesdeEpoch(1700000000), tipo: 'SELL', cantidad: 1.0001 });
  });

  it('ETH: entradas y transacciones fallidas', () => {
    const imp = new ImportadorEth();
    const dir = '0x' + 'a'.repeat(40);
    const base = {
      hash: '0x1', value: '2500000000000000000', timestamp: '2026-01-02T03:04:05.000000Z',
      from: { hash: '0xb' }, to: { hash: dir },
    };
    expect(imp.parseTx(base, dir)).toMatchObject({ ref: 'eth:0x1:in', tipo: 'BUY', cantidad: 2.5 });
    expect(imp.parseTx({ ...base, result: 'Reverted' }, dir)).toBeNull();
  });

  it('ADA: la cantidad es el neto en ADA (corrige la doble división de la versión PHP)', () => {
    const m = new ImportadorAda().parseTx({
      tx_hash: 'h1',
      tx_timestamp: 1700000000,
      inputs: [{ payment_addr: { bech32: 'otra' }, value: '600000000' }],
      outputs: [
        { payment_addr: { bech32: ADDR_ADA }, value: '250500000' },
        { payment_addr: { bech32: 'otra' }, value: '349000000' },
      ],
    }, ADDR_ADA);
    expect(m).toMatchObject({ ref: 'ada:h1:in', tipo: 'BUY', cantidad: 250.5 });
  });

  it('TRX: solo transferencias nativas con éxito', async () => {
    const imp = new ImportadorTrx();
    const tx = {
      txID: 't1', block_timestamp: 1700000000000, ret: [{ contract_ret: 'SUCCESS' }],
      raw_data: { contract: [{ type: 'TransferContract', parameter: { value: {
        owner_address: '410000000000000000000000000000000000000000',
        to_address: '41a614f803b6fd780986a42c78ec9c7f77e6ded13c', amount: 12345678,
      } } }] },
    };
    expect(await imp.parseTx(tx, USDT_TRX)).toMatchObject({ ref: 'trx:t1:in', tipo: 'BUY', cantidad: 12.345678 });
    expect(await imp.parseTx({ ...tx, ret: [{ contract_ret: 'REVERT' }] }, USDT_TRX)).toBeNull();
  });

  it('valida formatos de dirección', () => {
    expect(validaDireccion('btc', ADDR_BTC)).toBe(true);
    expect(validaDireccion('eth', '0x' + 'f'.repeat(40))).toBe(true);
    expect(validaDireccion('eth', '0x123')).toBe(false);
    expect(validaDireccion('trx', USDT_TRX)).toBe(true);
    expect(validaDireccion('xrp', 'rAlgo')).toBe(false);
  });
});
