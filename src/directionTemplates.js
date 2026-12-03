// Exploratory search seeds, not research results or claims of coverage.
export const DIRECTION_TEMPLATES = [
  ['demand', '新质消费需求测度与供需共演', ['consumer demand', 'consumption upgrading', 'product innovation']],
  ['food', '功能性食品消费与质量评价', ['functional foods', 'willingness to pay', 'food quality assessment']],
  ['aging', '银发康养消费', ['healthy ageing', 'long-term care', 'older consumers']],
  ['cockpit', '智慧座舱与用户体验', ['intelligent cockpit', 'driver experience', 'in-vehicle interface']],
  ['culture', '国潮文创与品牌认同', ['cultural identity', 'creative products', 'brand authenticity']],
  ['grain', '粮食物流与供应链协同', ['grain logistics', 'supply chain coordination', 'agricultural logistics']],
  ['tourism', '文旅农康融合', ['rural tourism', 'wellness tourism', 'agritourism']],
].map(([id, label, seeds]) => ({
  id, label,
  topics: seeds.map((seed, index) => ({ id: `${id}-${index}`, name: seed, keywords: seed, field: 'default' })),
}));
