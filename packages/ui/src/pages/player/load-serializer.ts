/**
 * 章节装载串行化（IPC-12）：播放器同时只允许一次章节装载落地。
 * 每次 begin() 递增 generation 并取消上一次在途的 production.playerChapter
 * 调用；被超越的装载在落地前用 isCurrent() 判定并整体丢弃，绝不乱序覆盖。
 */
export class LoadSerializer {
	private generation = 0
	private inflight: { cancel(): void } | undefined

	/** 开始一次新装载：取消在途调用，返回本次的 generation 号。 */
	begin(): number {
		this.inflight?.cancel()
		this.inflight = undefined
		return ++this.generation
	}

	/** 登记在途的可取消调用（同一时刻至多一个；重复登记替换前者）。 */
	track(call: { cancel(): void }): void {
		this.inflight = call
	}

	/** 在途调用结束（无论成败）：只有仍是当前登记的调用才清除。 */
	finish(call: { cancel(): void }): void {
		if (this.inflight === call) this.inflight = undefined
	}

	/** 本次装载是否仍然有效：false 表示已被更新的装载超越，必须丢弃。 */
	isCurrent(generation: number): boolean {
		return generation === this.generation
	}
}
