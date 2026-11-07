import { bytesToHex, isAddressEqual, recoverTransactionAddress, serializeTransaction, type Address, type LocalAccount } from "viem";
import { toAccount } from "viem/accounts";
import type { ControllerClient, EvmClaims } from "../controller/types.js";

/**
 * A viem account for the robot's peaq identity key. Every transaction goes to the controller as `id_tx`;
 * the key never leaves the SE050. It signs transactions only: the activation proof (`id_msg`) stays with Identity.
 */
export function identityAccount(controller: ControllerClient, address: Address, chainId: number): LocalAccount {
  return toAccount({
    address,
    async signTransaction(tx) {
      if (tx.chainId !== chainId) throw new Error(`identity: wrong chain ${tx.chainId}`);
      if (!tx.to) throw new Error("identity: contract creation is not allowed");
      if ((tx.value ?? 0n) !== 0n) throw new Error("identity: value must be 0");
      const fee = tx.maxFeePerGas ?? tx.gasPrice;
      if (tx.gas === undefined || fee === undefined) throw new Error("identity: gas and fee must be set before signing");

      const unsigned = serializeTransaction(tx);
      const claims: EvmClaims = {
        chain_id: chainId,
        to: tx.to,
        value_wei: "0",
        token_out: [],
        max_fee_wei: (tx.gas * fee).toString(),
        routers: [],
        dangerous: [],
      };
      const r = await controller.sign("id_tx", new Uint8Array(Buffer.from(unsigned.slice(2), "hex")), claims);
      if (!r.ok) throw new Error(`controller refused the identity transaction (${r.reason})`);
      if (r.sig.length !== 65 || ![0, 1, 27, 28].includes(r.sig[64])) throw new Error("identity: malformed signature from the controller");

      // The controller returns v as 27/28 for legacy and 0/1 for typed transactions. viem reads yParity for
      // typed transactions and v for legacy ones, so pass both.
      const yParity = r.sig[64] >= 27 ? r.sig[64] - 27 : r.sig[64];
      const signed = serializeTransaction(tx, {
        r: bytesToHex(r.sig.subarray(0, 32)),
        s: bytesToHex(r.sig.subarray(32, 64)),
        v: BigInt(27 + yParity),
        yParity,
      });
      const signer = await recoverTransactionAddress({ serializedTransaction: signed as Parameters<typeof recoverTransactionAddress>[0]["serializedTransaction"] });
      if (!isAddressEqual(signer, address)) throw new Error("controller signature does not recover to the identity address");
      return signed;
    },
    async signMessage() {
      throw new Error("identity: this account signs transactions only");
    },
    async signTypedData() {
      throw new Error("identity: this account signs transactions only");
    },
  });
}
