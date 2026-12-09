// Скрипт для проверки подробной информации по take-profit
export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем все открытые позиции с деталями
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit, trailing_stop FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log("Детальная информация по позициям:");
      console.log("=" * 50);
      
      for (const pos of positionsResult.results) {
        const risk = pos.avg_price - pos.stop_loss;
        const reward = pos.take_profit - pos.avg_price;
        const ratio = reward / risk;
        
        console.log(`\n📊 ${pos.symbol}:`);
        console.log(`  ID: ${pos.id}`);
        console.log(`  Кол-во: ${pos.amount}`);
        console.log(`  Цена входа: ${pos.avg_price}`);
        console.log(`  Stop-loss: ${pos.stop_loss}`);
        console.log(`  Take-profit: ${pos.take_profit}`);
        console.log(`  Trailing stop: ${pos.trailing_stop}`);
        console.log(`  Риск: ${risk.toFixed(2)}`);
        console.log(`  Прибыль: ${reward.toFixed(2)}`);
        console.log(`  Соотношение риск/прибыль: ${ratio.toFixed(2)}:1`);
        
        if (ratio > 5) {
          console.log(`  ⚠️  Внимание: высокий take-profit!`);
        }
      }
      
      return new Response(JSON.stringify({
        success: true,
        positions: positionsResult.results
      }), {
        headers: { 'Content-Type': 'application/json' }
      });
      
    } catch (error) {
      console.error("Ошибка:", error);
      return new Response(JSON.stringify({
        success: false,
        error: error.message
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      });
    }
  }
};