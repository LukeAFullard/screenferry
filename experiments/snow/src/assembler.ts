import { GenerationDecoder, GenerationPlan } from './erasure.ts';
import type { SnowSymbol } from './receiver.ts';

/** Collects verified symbols, from any number of receivers in any order, until the payload is whole. */
export class SnowAssembler {
  private id = '';
  private plan: GenerationPlan | undefined;
  private generations: GenerationDecoder[] = [];
  private size = 0;

  /** Returns true if the symbol was new. A symbol of a different transfer starts over. */
  add(s: SnowSymbol): boolean {
    const id = `${s.transferId}/${s.symbols}/${s.rate}`;
    if (id !== this.id) {
      this.id = id;
      const plan = new GenerationPlan(s.symbols);
      this.plan = plan;
      this.generations = Array.from(
        { length: plan.generations },
        (_, g) => new GenerationDecoder(plan.size(g)),
      );
      this.size = s.data.length;
    }
    return this.generations[s.generation].add(s.id, s.data);
  }

  /** True once nothing more of this generation is needed. */
  finished(generation: number): boolean {
    return this.generations[generation]?.complete ?? false;
  }
  get complete(): boolean {
    return this.plan !== undefined && this.generations.every((g) => g.complete);
  }
  /** Fraction of the needed symbols in hand. */
  get progress(): number {
    return this.plan ? this.received / this.plan.symbols : 0;
  }
  /** Useful payload bytes received so far, and in total. */
  get bytesReceived(): number {
    return this.received * this.size;
  }
  get totalBytes(): number | undefined {
    return this.plan && this.plan.symbols * this.size;
  }
  private get received(): number {
    return this.generations.reduce((s, g) => s + g.received, 0);
  }

  result(): Uint8Array {
    if (!this.complete || !this.plan) throw new Error('SnowAssembler: transfer is not complete');
    const all = new Uint8Array(this.plan.symbols * this.size);
    let at = 0;
    for (const g of this.generations) {
      for (let i = 0; i < g.k; i++, at += this.size) all.set(g.symbol(i), at);
    }
    const length = new DataView(all.buffer).getUint32(0);
    return all.slice(4, 4 + length);
  }
}
