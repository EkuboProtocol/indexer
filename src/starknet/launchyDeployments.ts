import type { Hex } from "viem";

export const LAUNCHY_CHAIN = 0x534e5f4d41494en;
export const CORE =
  "0x5dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b";
export const POSITIONS =
  0x2e0af29598b407c8716b17f6d2795eca1b471413fa03fb145a5e33722184067n;
export const FACTORY =
  "0x2a5450922931a27a07659f7f7e3b3e89e0ee484ba7efeabd5e3204365bfeb39";
export const GUARD =
  0x3963838671c146c90df69e2c98ecb6c54ea6ec9c8610ebf4709c6809706ee0dn;
export const FACTORY_CLASS =
  0x66f6bda5bf9a5d2ca04b91bfc1a79d51ff33461bb0cacf08dfe922b01dc725cn;
export const GUARD_CLASS =
  0x51f7efb5896d0cc2bce2d27d62e0e4107bde1d2eae6c1c9f0178832733e23e8n;
export const TOKEN_CLASS =
  0xb8619bf77e14fec7e3cf169b913079130032683f2d2b479187f6507509732bn;
const LEGACY_TOKEN =
  0x6000107f1e05731f8d97fb547c9f96b4f393f5ba34b95b4d1b4828bdc74be93n;
export interface LaunchyDeployment {
  address: Hex;
  factoryClass: bigint;
  tokenClass: bigint;
  guard: bigint;
  guardClass: bigint;
  firstBlock: number;
  rewardAbi: boolean;
  route: boolean;
}
export const deployments: readonly LaunchyDeployment[] = [
  {
    address: FACTORY,
    factoryClass: FACTORY_CLASS,
    tokenClass: TOKEN_CLASS,
    guard: GUARD,
    guardClass: GUARD_CLASS,
    firstBlock: 19172558,
    rewardAbi: true,
    route: true,
  },
  {
    address:
      "0x7f057ad3902040e1a4cd993899a1d775f0426f76f813acfdec110a5a8c0e8fa",
    factoryClass: FACTORY_CLASS,
    tokenClass: TOKEN_CLASS,
    guard: 0x476f433a847bed7aef113150226a3f922ba8e821172d635014d6481787f1dbn,
    guardClass: GUARD_CLASS,
    firstBlock: 19150465,
    rewardAbi: true,
    route: false,
  },
  {
    address:
      "0x38948e1e6887b2f6614561a41f6e82787a9c2747bfae89991a105f64b5c3604",
    factoryClass:
      0xdae4d2cf740e8b3b894df85c4aaee5382601be1089e92388be3224a482680bn,
    tokenClass: LEGACY_TOKEN,
    guard: 0x6d7662a861e570189e5d6967827c4c802842609996b7f2cdf236cb572c930a3n,
    guardClass:
      0x705dae5dfb9fc4c9ee74afc3d9aa47bbec63fa985bd6e2c2ccd3ddcc096ce6fn,
    firstBlock: 15224896,
    rewardAbi: false,
    route: false,
  },
  {
    address:
      "0x3865fb40c5b7a493299323e71967656243006101e6221246eccdda2bba356c3",
    factoryClass:
      0x726045e55f13114049469badddbdcab8385d0fe9c1cda5efa155070850e3a1n,
    tokenClass: LEGACY_TOKEN,
    guard: 0x6c90ced674399bf62eb83b6288e16c62c5e5a33819ce903452d8b278e739d52n,
    guardClass:
      0x45651136bcf3e8542c7a943a1e0b992aedd6c4fd74ed4b0a28198f28978c8cbn,
    firstBlock: 16052267,
    rewardAbi: false,
    route: false,
  },
];
export const LAUNCHY_START = Math.min(...deployments.map((d) => d.firstBlock));
export const factoryByAddress = new Map(
  deployments.map((d) => [BigInt(d.address), d]),
);
