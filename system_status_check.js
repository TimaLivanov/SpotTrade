// Скрипт для проверки состояния системы без прямого обращения к API
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🔍 Проверка состояния системы...");
      
      const results = {
        code_changes: null,
        database_strategies: null,
        database_positions: null,
        system_status: null
      };
      
      // 1. Проверка кода
      console.log("\n1. Проверка кода...");
      try {
        const indexFile = await env.ASSETS.get("worker/index.ts");
        if (indexFile) {
          const indexContent = await indexFile.text();
          const correctQuery = 'const { results } = await env.DB.prepare("SELECT * FROM strategies WHERE id IN (5, 9) ORDER BY id").all<any>();';
          const oldQuery = 'const { results } = await env.DB.prepare("SELECT * FROM strategies ORDER BY id").all<any>();';
          
          results.code_changes = {
            file_exists: true,
            uses_correct_query: indexContent.includes(correctQuery),
            uses_old_query: indexContent.includes(oldQuery),
            content_preview: indexContent.substring(0, 200) + "..."
          };
          
          if (indexContent.includes(correctQuery)) {
            console.log("✅ Код содержит правильный запрос для API стратегий");
          } else if (indexContent.includes(oldQuery)) {
            console.log("❌ Код содержит старый запрос для API стратегий");
          } else {
            console.log("⚠️  Не удалось определить тип запроса в коде");
          }
        } else {
          results.code_changes = { file_exists: false };
          console.log("❌ Файл worker/index.ts не найден");
        }
      } catch (error) {
        console.error("❌ Ошибка при проверке кода:", error);
        results.code_changes = { error: error.message };
      }
      
      // 2. Проверка базы данных стратегий
      console.log("\n2. Проверка базы данных стратегий...");
      try {
        const strategiesResult = await env.DB.prepare(
          "SELECT id, name, kind, description, is_active FROM strategies ORDER BY id"
        ).all();
        
        const approvedStrategies = strategiesResult.results.filter(s => s.id === 5 || s.id === 9);
        const otherStrategies = strategiesResult.results.filter(s => s.id !== 5 && s.id !== 9);
        
        results.database_strategies = {
          total: strategiesResult.results.length,
          approved: approvedStrategies.length,
          other: otherStrategies.length,
          approved_strategies: approvedStrategies,
          other_strategies: otherStrategies
        };
        
        console.log(`✅ В базе данных стратегий: ${strategiesResult.results.length}`);
        console.log(`✅ Утвержденных стратегий (ID 5, 9): ${approvedStrategies.length}`);
        console.log(`✅ Других стратегий: ${otherStrategies.length}`);
        
        if (approvedStrategies.length === 2) {
          console.log("✅ Обе утвержденные стратегии присутствуют в базе данных");
          approvedStrategies.forEach(s => {
            console.log(`  - ID ${s.id}: ${s.name} (${s.kind})`);
          });
        } else {
          console.log("❌ Не хватает утвержденных стратегий");
          if (approvedStrategies.filter(s => s.id === 5).length === 0) {
            console.log("  - Отсутствует стратегия ID 5");
          }
          if (approvedStrategies.filter(s => s.id === 9).length === 0) {
            console.log("  - Отсутствует стратегия ID 9");
          }
        }
        
        if (otherStrategies.length > 0) {
          console.log("⚠️  В базе данных есть другие стратегии:");
          otherStrategies.forEach(s => {
            console.log(`  - ID ${s.id}: ${s.name} (${s.kind})`);
          });
        }
      } catch (error) {
        console.error("❌ Ошибка при проверке стратегий в базе данных:", error);
        results.database_strategies = { error: error.message };
      }
      
      // 3. Проверка позиций
      console.log("\n3. Проверка позиций...");
      try {
        const positionsResult = await env.DB.prepare(
          "SELECT p.id, p.symbol, p.amount, p.avg_price, p.stop_loss, p.take_profit, b.name as bot_name, s.name as strategy_name, s.kind as strategy_kind FROM positions p LEFT JOIN bots b ON p.bot_id = b.id LEFT JOIN strategies s ON b.strategy_id = s.id WHERE p.status='open' AND p.amount > 0 ORDER BY p.created_at DESC"
        ).all();
        
        let positionsWithoutTP = 0;
        let positionsWithClassic = 0;
        let positionsWithAdaptive = 0;
        let totalRiskRewardRatio = 0;
        let countWithRatio = 0;
        
        const positionsList = [];
        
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
          
          positionsList.push({
            id: pos.id,
            symbol: pos.symbol,
            bot_name: pos.bot_name,
            strategy_name: pos.strategy_name,
            strategy_kind: pos.strategy_kind,
            has_tp: !!pos.take_profit && pos.take_profit > 0,
            ratio: pos.take_profit && pos.stop_loss ? (pos.take_profit - pos.avg_price) / (pos.avg_price - pos.stop_loss) : null
          });
        }
        
        const avgRiskRewardRatio = countWithRatio > 0 ? totalRiskRewardRatio / countWithRatio : 0;
        
        results.database_positions = {
          total: positionsResult.results.length,
          without_tp: positionsWithoutTP,
          with_classic: positionsWithClassic,
          with_adaptive: positionsWithAdaptive,
          avg_risk_reward_ratio: avgRiskRewardRatio.toFixed(2),
          positions: positionsList
        };
        
        console.log(`✅ Открытых позиций: ${positionsResult.results.length}`);
        console.log(`✅ Позиций без тейк-профита: ${positionsWithoutTP}`);
        console.log(`✅ Позиций на классической стратегии: ${positionsWithClassic}`);
        console.log(`✅ Позиций на экспериментальной стратегии: ${positionsWithAdaptive}`);
        console.log(`✅ Среднее соотношение риск/прибыль: ${avgRiskRewardRatio.toFixed(2)}:1`);
        
        if (positionsWithoutTP === 0) {
          console.log("✅ Все позиции имеют тейк-профит");
        } else {
          console.log(`⚠️  ${positionsWithoutTP} позиций не имеют тейк-профита`);
        }
      } catch (error) {
        console.error("❌ Ошибка при проверке позиций:", error);
        results.database_positions = { error: error.message };
      }
      
      // 4. Общая оценка состояния системы
      console.log("\n4. Общая оценка состояния системы...");
      
      const allChecks = [
        results.code_changes?.uses_correct_query,
        results.database_strategies?.approved === 2,
        results.database_positions?.without_tp === 0
      ];
      
      const passedChecks = allChecks.filter(check => check === true).length;
      const totalChecks = allChecks.length;
      
      results.system_status = {
        passed_checks: passedChecks,
        total_checks: totalChecks,
        health_percentage: Math.round((passedChecks / totalChecks) * 100)
      };
      
      console.log(`✅ Пройдено проверок: ${passedChecks}/${totalChecks}`);
      console.log(`✅ Здоровье системы: ${results.system_status.health_percentage}%`);
      
      if (passedChecks === totalChecks) {
        console.log("\n🎉 Система полностью готова к работе!");
      } else {
        console.log("\n⚠️  Система требует внимания:");
        
        if (!results.code_changes?.uses_correct_query) {
          console.log("  - Код содержит неверный запрос для API");
        }
        
        if (results.database_strategies?.approved !== 2) {
          console.log("  - В базе данных не хватает утвержденных стратегий");
        }
        
        if (results.database_positions?.without_tp > 0) {
          console.log("  - Есть позиции без тейк-профита");
        }
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Проверка состояния системы завершена",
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