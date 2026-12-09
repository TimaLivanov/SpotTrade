// Скрипт для проверки всех внесенных изменений
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🔍 Проверка всех внесенных изменений...");
      
      const results = {
        api_strategies: null,
        database_strategies: null,
        positions: null,
        code_changes: null
      };
      
      // 1. Проверка API стратегий
      console.log("\n1. Проверка API /api/v1/strategies...");
      try {
        const apiResponse = await fetch(`${env.API_BASE_URL || 'http://localhost:8000'}/api/v1/strategies`);
        const apiData = await apiResponse.json();
        
        const apiApproved = apiData.filter(s => s.id === 5 || s.id === 9);
        const apiOther = apiData.filter(s => s.id !== 5 && s.id !== 9);
        
        results.api_strategies = {
          success: apiOther.length === 0 && apiApproved.length === 2,
          total: apiData.length,
          approved: apiApproved.length,
          other: apiOther.length,
          approved_strategies: apiApproved,
          other_strategies: apiOther
        };
        
        console.log(`✅ API вернуло стратегий: ${apiData.length}`);
        console.log(`✅ Утвержденных стратегий: ${apiApproved.length}`);
        console.log(`✅ Других стратегий: ${apiOther.length}`);
        
        if (apiOther.length === 0) {
          console.log("✅ API корректно возвращает только две утвержденные стратегии");
        } else {
          console.log("❌ API возвращает неправильный список стратегий");
        }
      } catch (error) {
        console.error("❌ Ошибка при проверке API:", error);
        results.api_strategies = { success: false, error: error.message };
      }
      
      // 2. Проверка базы данных стратегий
      console.log("\n2. Проверка базы данных стратегий...");
      const dbStrategiesResult = await env.DB.prepare(
        "SELECT id, name, kind, description, is_active FROM strategies ORDER BY id"
      ).all();
      
      const dbApproved = dbStrategiesResult.results.filter(s => s.id === 5 || s.id === 9);
      const dbOther = dbStrategiesResult.results.filter(s => s.id !== 5 && s.id !== 9);
      
      results.database_strategies = {
        total: dbStrategiesResult.results.length,
        approved: dbApproved.length,
        other: dbOther.length,
        approved_strategies: dbApproved,
        other_strategies: dbOther
      };
      
      console.log(`✅ В базе данных стратегий: ${dbStrategiesResult.results.length}`);
      console.log(`✅ Утвержденных стратегий: ${dbApproved.length}`);
      console.log(`✅ Других стратегий: ${dbOther.length}`);
      
      // 3. Проверка позиций
      console.log("\n3. Проверка позиций...");
      const positionsResult = await env.DB.prepare(
        "SELECT p.id, p.symbol, p.amount, p.avg_price, p.stop_loss, p.take_profit, b.name as bot_name, s.name as strategy_name, s.kind as strategy_kind FROM positions p LEFT JOIN bots b ON p.bot_id = b.id LEFT JOIN strategies s ON b.strategy_id = s.id WHERE p.status='open' AND p.amount > 0 ORDER BY p.created_at DESC"
      ).all();
      
      let positionsWithoutTP = 0;
      let positionsWithClassic = 0;
      let positionsWithAdaptive = 0;
      let totalRiskRewardRatio = 0;
      let countWithRatio = 0;
      
      for (const pos of positionsResult.results) {
        if (!pos.take_profit || pos.take_profit === 0) {
          positionsWithoutTP++;
        } else {
          const risk = pos.avg_price - pos.stop_loss;
          const reward = pos.take_profit - pos.avg_price;
          const ratio = reward / risk;
          totalRiskRewardRatio += ratio;
          countWithRatio++;
        }
        
        if (pos.strategy_kind === 'classic') {
          positionsWithClassic++;
        } else if (pos.strategy_kind === 'adaptive') {
          positionsWithAdaptive++;
        }
      }
      
      const avgRiskRewardRatio = countWithRatio > 0 ? totalRiskRewardRatio / countWithRatio : 0;
      
      results.positions = {
        total: positionsResult.results.length,
        without_tp: positionsWithoutTP,
        with_classic: positionsWithClassic,
        with_adaptive: positionsWithAdaptive,
        avg_risk_reward_ratio: avgRiskRewardRatio.toFixed(2)
      };
      
      console.log(`✅ Открытых позиций: ${positionsResult.results.length}`);
      console.log(`✅ Позиций без тейк-профита: ${positionsWithoutTP}`);
      console.log(`✅ Позиций на классической стратегии: ${positionsWithClassic}`);
      console.log(`✅ Позиций на экспериментальной стратегии: ${positionsWithAdaptive}`);
      console.log(`✅ Среднее соотношение риск/прибыль: ${avgRiskRewardRatio.toFixed(2)}:1`);
      
      // 4. Проверка кода
      console.log("\n4. Проверка кода...");
      const indexFile = await env.ASSETS.get("worker/index.ts");
      if (indexFile) {
        const indexContent = await indexFile.text();
        const correctQuery = 'const { results } = await env.DB.prepare("SELECT * FROM strategies WHERE id IN (5, 9) ORDER BY id").all<any>();';
        
        results.code_changes = {
          uses_correct_query: indexContent.includes(correctQuery),
          file_exists: true
        };
        
        if (indexContent.includes(correctQuery)) {
          console.log("✅ Код содержит правильный запрос для API стратегий");
        } else {
          console.log("❌ Код не содержит правильный запрос для API стратегий");
        }
      } else {
        results.code_changes = { file_exists: false };
        console.log("❌ Файл worker/index.ts не найден");
      }
      
      // Итоговая сводка
      console.log("\n📊 Итоговая сводка:");
      console.log(`✅ API стратегий: ${results.api_strategies?.success ? 'Корректно' : 'Ошибка'}`);
      console.log(`✅ База данных стратегий: ${results.database_strategies?.approved === 2 ? 'Корректно' : 'Ошибка'}`);
      console.log(`✅ Позиции: ${results.positions?.without_tp === 0 ? 'Все имеют тейк-профит' : 'Есть позиции без тейк-профита'}`);
      console.log(`✅ Код: ${results.code_changes?.uses_correct_query ? 'Корректен' : 'Ошибка'}`);
      
      // Вывод рекомендаций
      if (results.api_strategies?.success && 
          results.database_strategies?.approved === 2 && 
          results.positions?.without_tp === 0 && 
          results.code_changes?.uses_correct_query) {
        console.log("\n🎉 Все изменения успешно применены! Система готова к работе.");
      } else {
        console.log("\n⚠️  Некоторые изменения требуют внимания.");
        
        if (results.api_strategies?.other?.length > 0) {
          console.log(" - API все еще возвращает лишние стратегии");
        }
        
        if (results.positions?.without_tp > 0) {
          console.log(" - Есть позиции без тейк-профита");
        }
        
        if (!results.code_changes?.uses_correct_query) {
          console.log(" - Код содержит неверный запрос");
        }
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Проверка всех изменений завершена",
        results: results,
        timestamp: new Date().toISOString()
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