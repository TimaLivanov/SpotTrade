// Быстрая проверка состояния системы
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🔍 Быстрая проверка системы...");
      
      // 1. Проверка API стратегий
      console.log("\n1. Проверка API стратегий...");
      const strategiesResult = await env.DB.prepare(
        "SELECT id, name, kind, description, is_active FROM strategies ORDER BY id"
      ).all();
      
      console.log(`Всего стратегий: ${strategiesResult.results.length}`);
      
      const approved = strategiesResult.results.filter(s => s.id === 5 || s.id === 9);
      const other = strategiesResult.results.filter(s => s.id !== 5 && s.id !== 9);
      
      console.log(`Утвержденных стратегий (ID 5, 9): ${approved.length}`);
      console.log(`Других стратегий: ${other.length}`);
      
      approved.forEach(s => {
        console.log(`  - ID ${s.id}: ${s.name} (${s.kind})`);
      });
      
      if (other.length > 0) {
        console.log("⚠️  Лишние стратегии:");
        other.forEach(s => {
          console.log(`  - ID ${s.id}: ${s.name} (${s.kind})`);
        });
      }
      
      // 2. Проверка позиций
      console.log("\n2. Проверка позиций...");
      const positionsResult = await env.DB.prepare(
        "SELECT p.id, p.symbol, p.amount, p.avg_price, p.stop_loss, p.take_profit, b.name as bot_name, s.name as strategy_name FROM positions p LEFT JOIN bots b ON p.bot_id = b.id LEFT JOIN strategies s ON b.strategy_id = s.id WHERE p.status='open' AND p.amount > 0"
      ).all();
      
      console.log(`Открытых позиций: ${positionsResult.results.length}`);
      
      let withoutTP = 0;
      positionsResult.results.forEach(pos => {
        if (!pos.take_profit || pos.take_profit === 0) {
          withoutTP++;
          console.log(`  ⚠️  Позиция ${pos.symbol} (ID ${pos.id}) не имеет тейк-профита`);
        } else {
          const ratio = (pos.take_profit - pos.avg_price) / (pos.avg_price - pos.stop_loss);
          console.log(`  ✅ Позиция ${pos.symbol} (ID ${pos.id}): TP=${pos.take_profit}, SL=${pos.stop_loss}, RR=${ratio.toFixed(2)}:1`);
        }
      });
      
      console.log(`Позиций без тейк-профита: ${withoutTP}`);
      
      // 3. Проверка кода
      console.log("\n3. Проверка кода...");
      const indexFile = await env.ASSETS.get("worker/index.ts");
      if (indexFile) {
        const content = await indexFile.text();
        if (content.includes('SELECT * FROM strategies WHERE id IN (5, 9)')) {
          console.log("✅ Код содержит правильный запрос для API");
        } else {
          console.log("❌ Код содержит неправильный запрос для API");
        }
      } else {
        console.log("❌ Не удалось прочитать файл worker/index.ts");
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Проверка завершена",
        strategies: {
          total: strategiesResult.results.length,
          approved: approved.length,
          other: other.length
        },
        positions: {
          total: positionsResult.results.length,
          without_tp: withoutTP
        }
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