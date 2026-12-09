// Worker для установки более разумных take-profit (2:1 вместо 3:1)
export default {
  async fetch(request, env, ctx) {
    try {
      // Получаем все открытые позиции
      const positionsResult = await env.DB.prepare(
        "SELECT id, symbol, amount, avg_price, stop_loss, take_profit, trailing_stop FROM positions WHERE status='open' AND amount > 0"
      ).all();
      
      console.log("Установка более разумных take-profit (2:1)...");
      console.log("Найдено открытых позиций:", positionsResult.results.length);
      
      if (positionsResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "Открытых позиций нет"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      let updatedCount = 0;
      let changes = [];
      
      for (const pos of positionsResult.results) {
        const risk = pos.avg_price - pos.stop_loss;
        const current_tp = pos.take_profit;
        const current_ratio = current_tp ? (current_tp - pos.avg_price) / risk : 0;
        
        // Используем соотношение 2:1 вместо 3:1
        const reasonable_tp = pos.avg_price + (risk * 2);
        
        console.log(`\n📊 ${pos.symbol}:`);
        console.log(`  Цена входа: ${pos.avg_price}`);
        console.log(`  Stop-loss: ${pos.stop_loss}`);
        console.log(`  Текущий TP: ${current_tp} (соотношение ${current_ratio.toFixed(2)}:1)`);
        console.log(`  Новый TP: ${reasonable_tp} (соотношение 2:1)`);
        
        // Обновляем позицию только если текущий TP выше разумного
        if (current_tp > reasonable_tp) {
          await env.DB.prepare(
            "UPDATE positions SET take_profit = ? WHERE id = ?"
          ).bind(reasonable_tp, pos.id).run();
          
          updatedCount++;
          changes.push({
            symbol: pos.symbol,
            old_tp: current_tp,
            new_tp: reasonable_tp,
            ratio: 2
          });
          
          console.log(`  ✅ Take-profit снижен`);
        } else {
          console.log(`  ⏭️  TP уже в разумных пределах`);
        }
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: `Успешно обновлено take-profit для ${updatedCount} позиций`,
        updated_positions: updatedCount,
        total_positions: positionsResult.results.length,
        changes: changes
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