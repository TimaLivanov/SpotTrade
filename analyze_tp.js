// Анализ текущих take-profit и предложение более разумных значений
const positions = [
  {
    id: 1,
    symbol: "STRK/USDT",
    avg_price: 0.05934,
    stop_loss: 0.036057,
    take_profit: 0.129189,
    trailing_stop: 0.039549
  },
  {
    id: 2,
    symbol: "ALGO/USDT",
    avg_price: 0.12127,
    stop_loss: 0.087029,
    take_profit: 0.22399300000000003,
    trailing_stop: 0.093686
  },
  {
    id: 3,
    symbol: "PEPE/USDT",
    avg_price: 0.000003517,
    stop_loss: 0.000003,
    take_profit: 0.000005068,
    trailing_stop: 0.000003
  },
  {
    id: 4,
    symbol: "ZETA/USDT",
    avg_price: 0.04335,
    stop_loss: 0.019349,
    take_profit: 0.115353,
    trailing_stop: 0.015349
  }
];

console.log("Анализ текущих take-profit:");
console.log("=".repeat(60));

for (const pos of positions) {
  const risk = pos.avg_price - pos.stop_loss;
  const current_reward = pos.take_profit - pos.avg_price;
  const current_ratio = current_reward / risk;
  
  console.log(`\n📊 ${pos.symbol}:`);
  console.log(`  Цена входа: ${pos.avg_price}`);
  console.log(`  Stop-loss: ${pos.stop_loss}`);
  console.log(`  Текущий TP: ${pos.take_profit}`);
  console.log(`  Текущий риск: ${risk.toFixed(6)}`);
  console.log(`  Текущая прибыль: ${current_reward.toFixed(6)}`);
  console.log(`  Текущее соотношение: ${current_ratio.toFixed(2)}:1`);
  
  // Предлагаем более разумные значения
  const reasonable_ratio = 2.0; // 2:1 вместо 3:1
  const reasonable_tp = pos.avg_price + (risk * reasonable_ratio);
  const reasonable_reward = reasonable_tp - pos.avg_price;
  
  console.log(`  🎯 Рекомендуемый TP: ${reasonable_tp.toFixed(6)}`);
  console.log(`  🎯 Рекомендуемая прибыль: ${reasonable_reward.toFixed(6)}`);
  console.log(`  🎯 Соотношение: ${reasonable_ratio}:1`);
  
  if (current_ratio > reasonable_ratio) {
    console.log(`  ✅ Текущий TP слишком высокий, можно снизить`);
  }
}

console.log("\n" + "=".repeat(60));
console.log("Рекомендации:");
console.log("1. Использовать соотношение 2:1 вместо 3:1 для более реалистичных целей");
console.log("2. Для волатильных монет можно использовать 1.5:1");
console.log("3. Для стабильных монет можно использовать 2.5:1");