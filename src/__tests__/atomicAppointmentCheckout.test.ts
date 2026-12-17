import {
  Account,
  Asset,
  Keypair,
  Memo,
  Networks,
  StrKey,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
} from '@stellar/stellar-sdk';
import {
  AtomicBatchRollbackError,
  buildAppointmentCheckoutBatch,
  executeAtomicAppointmentCheckout,
  parseBatchSimulationDiagnostic,
  type AtomicCheckoutRpcServer,
} from '@/lib/stellar';

describe('Issue #198: Multi-operation atomic transaction batches for appointment checkout', () => {
  const sourceKeypair = Keypair.random();
  const doctorKeypair = Keypair.random();
  const validContractId = StrKey.encodeContract(Buffer.alloc(32, 7));

  function makeSourceAccount() {
    return new Account(sourceKeypair.publicKey(), '1000');
  }

  function makeValidBatchParams() {
    return {
      sourceAccount: makeSourceAccount(),
      payment: {
        destination: doctorKeypair.publicKey(),
        amount: '50.0000000',
        asset: Asset.native(),
      },
      contractInvocation: {
        contractId: validContractId,
        method: 'book_appointment',
        args: [nativeToScVal('apt-198', { type: 'string' })],
      },
      dataRecord: {
        name: 'appt:apt-198',
        value: 'confirmed:2026-12-16',
      },
      memo: Memo.text('heliora-checkout'),
      networkPassphrase: Networks.TESTNET,
    };
  }

  describe('buildAppointmentCheckoutBatch', () => {
    it('builds a single envelope containing payment, contract invocation, and manageData operations in order', () => {
      const built = buildAppointmentCheckoutBatch(makeValidBatchParams());

      expect(built.operationCount).toBe(3);
      expect(built.operationKinds).toEqual(['payment', 'invokeHostFunction', 'manageData']);
      expect(built.transaction.operations).toHaveLength(3);

      const [op0, op1, op2] = built.transaction.operations;
      expect(op0?.type).toBe('payment');
      expect(op1?.type).toBe('invokeHostFunction');
      expect(op2?.type).toBe('manageData');

      const parsed = TransactionBuilder.fromXDR(built.xdr, Networks.TESTNET) as Transaction;
      expect(parsed.operations).toHaveLength(3);
      expect(parsed.operations[0]?.type).toBe('payment');
      expect(parsed.operations[1]?.type).toBe('invokeHostFunction');
      expect(parsed.operations[2]?.type).toBe('manageData');
      expect(parsed.memo.value).toBe('heliora-checkout');
    });

    it('rejects invalid payment destination with validation rollback diagnostic', () => {
      const params = makeValidBatchParams();
      params.payment.destination = 'INVALID_ADDRESS';

      try {
        buildAppointmentCheckoutBatch(params);
        fail('Expected AtomicBatchRollbackError');
      } catch (err) {
        expect(err).toBeInstanceOf(AtomicBatchRollbackError);
        const rollback = err as AtomicBatchRollbackError;
        expect(rollback.diagnostic.failedPhase).toBe('validation');
        expect(rollback.diagnostic.failedOperationIndex).toBe(0);
        expect(rollback.diagnostic.failedOperationKind).toBe('payment');
        expect(rollback.diagnostic.rolledBack).toBe(true);
      }
    });

    it('rejects non-positive payment amounts', () => {
      const params = makeValidBatchParams();
      params.payment.amount = '0';

      expect(() => buildAppointmentCheckoutBatch(params)).toThrow(AtomicBatchRollbackError);
    });

    it('rejects invalid contract IDs', () => {
      const params = makeValidBatchParams();
      params.contractInvocation.contractId = 'GNOTACONTRACT';

      try {
        buildAppointmentCheckoutBatch(params);
        fail('Expected AtomicBatchRollbackError');
      } catch (err) {
        expect(err).toBeInstanceOf(AtomicBatchRollbackError);
        const rollback = err as AtomicBatchRollbackError;
        expect(rollback.diagnostic.failedOperationIndex).toBe(1);
        expect(rollback.diagnostic.failedOperationKind).toBe('invokeHostFunction');
      }
    });

    it('rejects manageData records exceeding 64-byte Stellar limit', () => {
      const params = makeValidBatchParams();
      params.dataRecord.value = 'x'.repeat(65);

      try {
        buildAppointmentCheckoutBatch(params);
        fail('Expected AtomicBatchRollbackError');
      } catch (err) {
        expect(err).toBeInstanceOf(AtomicBatchRollbackError);
        const rollback = err as AtomicBatchRollbackError;
        expect(rollback.diagnostic.failedOperationIndex).toBe(2);
        expect(rollback.diagnostic.failedOperationKind).toBe('manageData');
      }
    });
  });

  describe('parseBatchSimulationDiagnostic', () => {
    it('identifies operation index from explicit simulation error text', () => {
      const diag = parseBatchSimulationDiagnostic('Simulation failed at operation #1: HostError');
      expect(diag.failedPhase).toBe('simulate');
      expect(diag.failedOperationIndex).toBe(1);
      expect(diag.failedOperationKind).toBe('invokeHostFunction');
      expect(diag.rolledBack).toBe(true);
    });

    it('infers payment operation from op_underfunded error', () => {
      const diag = parseBatchSimulationDiagnostic({ error: 'tx_failed: op_underfunded' });
      expect(diag.failedOperationIndex).toBe(0);
      expect(diag.failedOperationKind).toBe('payment');
    });

    it('infers manageData operation from manage_data error', () => {
      const diag = parseBatchSimulationDiagnostic('manage_data_low_reserve');
      expect(diag.failedOperationIndex).toBe(2);
      expect(diag.failedOperationKind).toBe('manageData');
    });
  });

  describe('executeAtomicAppointmentCheckout', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('executes all 3 operations atomically under a single signature', async () => {
      const built = buildAppointmentCheckoutBatch(makeValidBatchParams());
      jest.spyOn(rpc, 'assembleTransaction').mockReturnValue({
        build: () => built.transaction,
      } as unknown as TransactionBuilder);

      const mockServer: AtomicCheckoutRpcServer = {
        getAccount: jest.fn().mockResolvedValue(makeSourceAccount()),
        simulateTransaction: jest.fn().mockResolvedValue({
          id: 'sim-1',
          latestLedger: 12345,
          minResourceFee: '1000',
          cost: { cpuInsns: '1000', memBytes: '500' },
          transactionData: {} as never,
          events: [],
        }),
        sendTransaction: jest.fn().mockResolvedValue({
          status: 'PENDING',
          hash: 'txhash-atomic-198',
        }),
        pollTransaction: jest.fn().mockResolvedValue({
          status: rpc.Api.GetTransactionStatus.SUCCESS,
        }),
      };

      const signMock = jest.fn().mockImplementation(async (xdr: string) => xdr);

      const result = await executeAtomicAppointmentCheckout(
        {
          source: sourceKeypair.publicKey(),
          payment: makeValidBatchParams().payment,
          contractInvocation: makeValidBatchParams().contractInvocation,
          dataRecord: makeValidBatchParams().dataRecord,
          networkPassphrase: Networks.TESTNET,
        },
        signMock,
        mockServer,
      );

      expect(signMock).toHaveBeenCalledTimes(1);
      expect(mockServer.simulateTransaction).toHaveBeenCalledTimes(1);
      expect(mockServer.sendTransaction).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        hash: 'txhash-atomic-198',
        operationCount: 3,
        operationKinds: ['payment', 'invokeHostFunction', 'manageData'],
        signaturesRequired: 1,
        status: 'CONFIRMED',
      });
    });

    it('rolls back with diagnostic before requesting wallet signature on simulation error', async () => {
      const mockServer: AtomicCheckoutRpcServer = {
        getAccount: jest.fn().mockResolvedValue(makeSourceAccount()),
        simulateTransaction: jest.fn().mockResolvedValue({
          id: 'sim-err',
          latestLedger: 12345,
          error: 'HostError: Error(Contract, #4) slot already booked',
        }),
        sendTransaction: jest.fn(),
        pollTransaction: jest.fn(),
      };

      const signMock = jest.fn();

      try {
        await executeAtomicAppointmentCheckout(
          {
            source: sourceKeypair.publicKey(),
            payment: makeValidBatchParams().payment,
            contractInvocation: makeValidBatchParams().contractInvocation,
            dataRecord: makeValidBatchParams().dataRecord,
            networkPassphrase: Networks.TESTNET,
          },
          signMock,
          mockServer,
        );
        fail('Expected AtomicBatchRollbackError');
      } catch (err) {
        expect(err).toBeInstanceOf(AtomicBatchRollbackError);
        const rollback = err as AtomicBatchRollbackError;
        expect(rollback.diagnostic.failedPhase).toBe('simulate');
        expect(rollback.diagnostic.failedOperationIndex).toBe(1);
        expect(rollback.diagnostic.failedOperationKind).toBe('invokeHostFunction');
        expect(rollback.diagnostic.rolledBack).toBe(true);
        expect(signMock).not.toHaveBeenCalled();
        expect(mockServer.sendTransaction).not.toHaveBeenCalled();
      }
    });
  });
});
