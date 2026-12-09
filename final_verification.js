// Финальная проверка всех изменений
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🔍 Финальная проверка всех изменений...");
      
      // 1. Проверка API стратегий
      console.log("\n1. Проверка API стратегий...");
      const strategiesResult = await env.DB.prepare(
        "SELECT id, name, kind, description, is_active FROM strategies ORDER BY id"
      ).all();
      
      console.log(`Всего стратегий в базе: ${strategiesResult.results.length}`);
      
      const approved = strategiesResult.results.filter(s => s.id === 5 || s.id === 9);
      const other = strategiesResult.results.filter(s => s.id !== 5 && s.id !== 9);
      
      console.log(`Утвержденные стратегии (ID 5, 9): ${approved.length}`);
      console.log(`Другие стратегии: ${other.length}`);
      
      approved.forEach(s => {
        console.log(`  ✅ ID ${s.id}: ${s.name} (${s.kind})`);
      });
      
      if (other.length > 0) {
        console.log("❌ Лишние стратегии:");
        other.forEach(s => {
          console.log(`  - ID ${s.id}: ${s.name} (${s.kind})`);
        });
      }
      
      // 2. Проверка кода
      console.log("\n2. Проверка кода...");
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
      
      // 3. Проверка позиций
      console.log("\n3. Проверка позиций...");
      const positionsResult = await env.DB.prepare(
        "SELECT p.id, p.symbol, p.amount, p.avg_price, p.stop_loss, p.take_profit, b.name as bot_name, s.name as strategy_name FROM positions p LEFT JOIN bots b ON p.bot_id = b.id LEFT JOIN strategies s ON b.strategy_id = s.id WHERE p.status='open' AND p.amount > 0"
      ).all();
      
      console.log(`Открытых позиций: ${positionsResult.results.length}`);
      
      let withoutTP = 0;
      let classicCount = 0;
      let adaptiveCount = 0;
      
      positionsResult.results.forEach(pos => {
        if (!pos.take_profit || pos.take_profit === 0) {
          withoutTP++;
          console.log(`  ⚠️  Позиция ${pos.symbol} (ID ${pos.id}) не имеет тейк-профита`);
        } else {
          const ratio = (pos.take_profit - pos.avg_price) / (pos.avg_price - pos.stop_loss);
          console.log(`  ✅ Позиция ${pos.symbol} (ID ${pos.id}): TP=${pos.take_profit}, SL=${pos.stop_loss}, RR=${ratio.toFixed(2)}:1`);
        }
        
        if (pos.strategy_name && pos.strategy_name.includes('Classic')) {
          classicCount++;
        } else if (pos.strategy_name && pos.strategy_name.includes('Adaptive')) {
          adaptiveCount++;
        }
      });
      
      console.log(`Позиций без тейк-профита: ${withoutTP}`);
      console.log(`Позиций на классической стратегии: ${classicCount}`);
      console.log(`Позиций на экспериментальной стратегии: ${adaptiveCount}`);
      
      // 4. Проверка ботов
      console.log("\n4. Проверка ботов...");
      const botsResult = await env.DB.prepare(
        "SELECT id, name, strategy_id, is_active FROM bots ORDER BY id"
      ).all();
      
      console.log(`Всего ботов: ${botsResult.results.length}`);
      
      let botsWithClassic = 0;
      let botsWithAdaptive = 0;
      let botsWithoutStrategy = 0;
      
      botsResult.results.forEach(bot => {
        if (!bot.strategy_id) {
          botsWithoutStrategy++;
          console.log(`  ⚠️  Бот ${bot.name} (ID ${bot.id}) не имеет стратегии`);
        } else if (bot.strategy_id === 5) {
          botsWithClassic++;
          console.log(`  ✅ Бот ${bot.name} использует классическую стратегию`);
        } else if (bot.strategy_id === 9) {
          botsWithAdaptive++;
          console.log(`  ✅ Бот ${bot.name} использует экспериментальную стратегию`);
        } else {
          console.log(`  ❌ Бот ${bot.name} использует другую стратегию (ID ${bot.strategy_id})`);
        }
      });
      
      console.log(`Ботов с классической стратегией: ${botsWithClassic}`);
      console.log(`Ботов с экспериментальной стратегией: ${botsWithAdaptive}`);
      console.log(`Ботов без стратегии: ${botsWithoutStrategy}`);
      
      // 5. Итоговая оценка
      console.log("\n5. Итоговая оценка...");
      
      const allChecks = [
        approved.length === 2,
        other.length === 0,
        withoutTP === 0,
        botsWithoutStrategy === 0,
        indexFile && (await indexFile.text()).includes('SELECT * FROM strategies WHERE id IN (5, 9)')
      ];
      
      const passedChecks = allChecks.filter(check => check === true).length;
      const totalChecks = allChecks.length;
      
      console.log(`Пройдено проверок: ${passedChecks}/${totalChecks}`);
      console.log(`Здоровье системы: ${Math.round((passedChecks / totalChecks) * 100)}%`);
      
      if (passedChecks === totalChecks) {
        console.log("\n🎉 Система полностью готова к работе!");
        console.log("✅ Все изменения успешно применены");
        console.log("✅ При создании бота будут показаны только две стратегии");
        console.log("✅ Все позиции имеют корректные уровни тейк-профита");
      } else {
        console.log("\n⚠️  Система требует внимания");
        
        if (approved.length !== 2) {
          console.log("❌ Не хватает утвержденных стратегий");
        }
        
        if (other.length > 0) {
          console.log("❌ Есть лишние стратегии");
        }
        
        if (withoutTP > 0) {
          console.log("❌ Есть позиции без тейк-профита");
        }
        
        if (botsWithoutStrategy > 0) {
          console.log("❌ Есть боты без стратегии");
        }
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Финальная проверка завершена",
        results: {
          strategies: {
            total: strategiesResult.results.length,
            approved: approved.length,
            other: other.length
          },
          positions: {
            total: positionsResult.results.length,
            without_tp: withoutTP,
            classic: classicCount,
            adaptive: adaptiveCount
          },
          bots: {
            total: botsResult.results.length,
            with_classic: botsWithClassic,
            with_adaptive: botsWithAdaptive,
            without_strategy: botsWithoutStrategy
          },
          code_check: indexFile && (await indexFile.text()).includes('SELECT * FROM strategies WHERE id IN (5, 9)')
        },
        health: {
          passed_checks: passedChecks,
          total_checks: totalChecks,
          percentage: Math.round((passedChecks / totalChecks) * 100)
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