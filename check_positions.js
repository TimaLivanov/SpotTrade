// Скрипт для проверки текущих позиций через Worker
export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем все открытые позиции
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit, trailing_stop FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log("Найдено открытых позиций:", positionsResult.results.length);
      
      if (positionsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Открытых позиций нет"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      // Фильтруем позиции без take_profit
      const positionsWithoutTP = positionsResult.results.filter(p => !p.take_profit);
      console.log("Позиций без take-profit:", positionsWithoutTP.length);
      
      // Выводим все позиции
      const allPositions = positionsResult.results.map(p => ({
        id: p.id,
        symbol: p.symbol,
        amount: p.amount,
        avg_price: p.avg_price,
        stop_loss: p.stop_loss,
        take_profit: p.take_profit,
        trailing_stop: p.trailing_stop,
        has_tp: !!p.take_profit
      }));
      
      return new Response(JSON.stringify({
        success: true,
        total_positions: positionsResult.results.length,
        positions_without_tp: positionsWithoutTP.length,
        positions: allPositions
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