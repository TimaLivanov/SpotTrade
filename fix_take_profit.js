// Скрипт для установки take-profit для позиций, у которых его нет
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
      
      if (positionsWithoutTP.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Все позиции уже имеют take-profit!"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      // Устанавливаем take-profit для каждой позиции без него
      let updatedCount = 0;
      for (const pos of positionsWithoutTP) {
        console.log(`Обработка позиции ${pos.symbol}:`);
        console.log(`  Цена: ${pos.avg_price}, SL: ${pos.stop_loss}`);
        
        // Рассчитываем простой take-profit на основе stop-loss
        const risk = pos.avg_price - pos.stop_loss;
        const target = pos.avg_price + risk * 3; // 3:1 Risk/Reward
        
        console.log(`  Рассчитанный TP: ${target}`);
        
        // Обновляем позицию
        await env.DB.prepare(
          "UPDATE positions SET take_profit = ? WHERE id = ?"
        ).bind(target, pos.id).run();
        
        updatedCount++;
        console.log(`  ✅ Take-profit установлен`);
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: `Успешно установлено take-profit для ${updatedCount} позиций`,
        updated_positions: updatedCount,
        total_positions: positionsResult.results.length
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