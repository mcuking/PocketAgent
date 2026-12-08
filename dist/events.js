/**
 * 事件分发层
 *
 * 对应 Super-agent 的架构第二层「事件分发」。核心是两级 Filter：
 *  1. 程序层快路径（Filter）：规则决定，几乎零成本；
 *  2. 语义层慢路径（SemanticFilter）：需要模型协助判断意图时才走。
 * 过滤后的"相关事件"由 Thread 订阅，直通到对应任务。
 */
/**
 * EventBus —— 事件分发的中枢。
 * 所有事件先进这里，经两级过滤后路由到订阅者（Thread/Task）。
 */
export class EventBus {
    subscriptions = [];
    subscribe(sub) {
        this.subscriptions.push(sub);
        return () => {
            this.subscriptions = this.subscriptions.filter((s) => s.id !== sub.id);
        };
    }
    /** 分发一条事件：先程序层过滤，命中再决定是否要过语义层 */
    async dispatch(event) {
        for (const sub of this.subscriptions) {
            if (sub.threadId && sub.threadId !== event.threadId)
                continue;
            if (sub.program && !sub.program(event))
                continue;
            if (sub.semantic) {
                const relevant = await sub.semantic(event);
                if (!relevant)
                    continue;
            }
            await sub.deliver(event);
        }
    }
}
/** 事件 id 生成器（简单递增 + 时间戳，够用即可） */
let seq = 0;
export function createEvent(source, text, extra) {
    return {
        id: `evt_${Date.now()}_${seq++}`,
        source,
        text,
        createdAt: Date.now(),
        ...extra,
    };
}
//# sourceMappingURL=events.js.map