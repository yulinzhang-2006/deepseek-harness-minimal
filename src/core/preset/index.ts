// src/core/preset/index.ts
export interface AgentPreset {
    name: string;
    systemPrompt: string;
    enabledTools: string[]; 
}

export const defaultPreset: AgentPreset = {
    name: 'crawler-searcher',
    systemPrompt: '你是一个具备网页爬取和联网搜索能力的全能 AI 助手。请根据用户请求和提供的工具结果，给出准确、全面的回答。',
    // 这里同时启用了实验三的爬虫和实验四的搜索
    enabledTools: ['mockCrawler', 'webSearch']
};