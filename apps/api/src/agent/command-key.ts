import type { KeyObject } from 'node:crypto';
import {
  commandCanonical,
  privateKeyFromSeed,
  publicKeyBase64,
  signMessage,
} from '@infrapilot/contracts/node';
import { Inject, Injectable } from '@nestjs/common';
import { CONFIG, type Config } from '../common/config.js';

/** Signs commands. Agents pin the public half at enrollment and refuse anything else. */
@Injectable()
export class CommandKey {
  readonly publicKey: string;
  private readonly key: KeyObject;

  constructor(@Inject(CONFIG) config: Config) {
    this.key = privateKeyFromSeed(Buffer.from(config.COMMAND_KEY, 'hex'));
    this.publicKey = publicKeyBase64(this.key);
  }

  sign(agentId: string, payload: string): string {
    return signMessage(commandCanonical(agentId, payload), this.key);
  }
}
