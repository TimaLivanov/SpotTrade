// Финальная проверка take-profit
export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем все открытые позиции
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit, trailing_stop FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log("Финальная проверка take-profit:");
      console.log("Найдено открытых позиций:", positionsResult.results.length);
      
      if (positionsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Открытых позиций нет"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      let summary = [];
      
      for (const pos of positionsResult.results) {
        const risk = pos.avg_price - pos.stop_loss;
        const reward = pos.take_profit - pos.avg_price;
        const ratio = reward / risk;
        
        summary.push({
          symbol: pos.symbol,
          avg_price: pos.avg_price,
          stop_loss: pos.stop_loss,
          take_profit: pos.take_profit,
          trailing_stop: pos.trailing_stop,
          risk: risk,
          reward: reward,
          ratio: ratio
        });
      }
      
      return new Response(JSON.stringify({
        success: true,
        total_positions: positionsResult.results.length,
        summary: summary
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