// Скрипт для гарантии, что используются только утвержденные стратегии ID 5 и ID 9
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🎯 Гарантия использования только утвержденных стратегий ID 5 и ID 9...");
      
      // Шаг 1: Получаем все стратегии
      const allStrategiesResult = await env.DB.prepare(
        "SELECT id, name, kind, description, is_active FROM strategies ORDER BY id"
      ).all();
      
      console.log(`Всего стратегий в системе: ${allStrategiesResult.results.length}`);
      
      // Шаг 2: Проверяем наличие утвержденных стратегий
      const approvedStrategy5 = allStrategiesResult.results.find(s => s.id === 5);
      const approvedStrategy9 = allStrategiesResult.results.find(s => s.id === 9);
      
      console.log('\n🎯 Проверка утвержденных стратегий:');
      console.log(`  Стратегия ID 5: ${approvedStrategy5 ? `✅ ${approvedStrategy5.name}` : '❌ Не найдена'}`);
      console.log(`  Стратегия ID 9: ${approvedStrategy9 ? `✅ ${approvedStrategy9.name}` : '❌ Не найдена'}`);
      
      // Если какая-то из стратегий отсутствует, создаем ее
      if (!approvedStrategy5) {
        console.log('\n🔧 Создание стратегии ID 5...');
        const newStrategy5 = await env.DB.prepare(
          `INSERT INTO strategies (id, name, kind, description, params, is_active) 
           VALUES (?, ?, ?, ?, ?, ?) RETURNING *`
        ).bind(
          5,
          "Classic/Основная стратегия",
          "classic",
          "Основная классическая стратегия с фильтром по биткоину",
          JSON.stringify({
            indicators: {
              ema: { enabled: true, fast: 12, slow: 26 },
              rsi: { enabled: true, period: 14, overbought: 70, oversold: 30 },
              macd: { enabled: true, fast: 12, slow: 26, signal: 9 },
              bollinger: { enabled: false },
              atr: { enabled: true, period: 14, slMult: 2.0, tpMult: 2.5 }
            },
            exit: {
              stopLossPct: 2,
              takeProfitPct: 4,
              doubleExit: {
                enabled: true,
                partialExitRatio: 0.6,
                trailingStop: 2.0,
                adaptiveTarget: {
                  enabled: true,
                  useTechnicalAnalysis: true
                }
              }
            },
            kind: "classic"
          }),
          1
        ).first();
        
        console.log(`  ✅ Создана: ${newStrategy5.name} (ID: ${newStrategy5.id})`);
        approvedStrategy5 = newStrategy5;
      }
      
      if (!approvedStrategy9) {
        console.log('\n🔧 Создание стратегии ID 9...');
        const newStrategy9 = await env.DB.prepare(
          `INSERT INTO strategies (id, name, kind, description, params, is_active) 
           VALUES (?, ?, ?, ?, ?, ?) RETURNING *`
        ).bind(
          9,
          "Adaptive/Экспериментальная стратегия",
          "adaptive",
          "Экспериментальная стратегия с отключенным фильтром по биткоину",
          JSON.stringify({
            indicators: {
              adaptive: {
                enabled: true,
                lookback: 14,
                entryThreshold: 0,
                btcGate: false, // Отключенный фильтр по биткоину
                rsDays: 0,
                rsMin: 0,
                regimeDays: 0,
                regimeBullPct: 10,
                regimeBearPct: -10
              },
              ema: { enabled: true, fast: 12, slow: 26 },
              rsi: { enabled: true, period: 14, overbought: 70, oversold: 30 },
              macd: { enabled: true, fast: 12, slow: 26, signal: 9 },
              bollinger: { enabled: false },
              atr: { enabled: true, period: 14, slMult: 2.0, tpMult: 2.5 }
            },
            exit: {
              stopLossPct: 2,
              takeProfitPct: 4,
              doubleExit: {
                enabled: true,
                partialExitRatio: 0.6,
                trailingStop: 2.0,
                adaptiveTarget: {
                  enabled: true,
                  useTechnicalAnalysis: true
                }
              }
            },
            kind: "adaptive"
          }),
          1
        ).first();
        
        console.log(`  ✅ Создана: ${newStrategy9.name} (ID: ${newStrategy9.id})`);
        approvedStrategy9 = newStrategy9;
      }
      
      // Шаг 3: Получаем всех ботов
      const allBotsResult = await env.DB.prepare(
        "SELECT id, name, strategy_id, is_active FROM bots ORDER BY id"
      ).all();
      
      console.log(`\n🤖 Найдено ботов: ${allBotsResult.results.length}`);
      
      // Шаг 4: Переносим боты на утвержденные стратегии
      console.log('\n🔄 Перенос ботов на утвержденные стратегии...');
      
      const migrationResults = [];
      let migratedCount = 0;
      
      for (const bot of allBotsResult.results) {
        // Если бот уже использует одну из утвержденных стратегий, пропускаем
        if (bot.strategy_id === 5 || bot.strategy_id === 9) {
          continue;
        }
        
        // Определяем, на какую стратегию переносить
        let targetStrategyId;
        const currentStrategy = allStrategiesResult.results.find(s => s.id === bot.strategy_id);
        
        if (currentStrategy && currentStrategy.kind === 'adaptive') {
          // Если текущая стратегия adaptive, переносим на экспериментальную (ID 9)
          targetStrategyId = 9;
        } else {
          // Во всех остальных случаях - на классическую (ID 5)
          targetStrategyId = 5;
        }
        
        console.log(`\n🤖 Перенос бота ${bot.name} (ID: ${bot.id})`);
        console.log(`  Текущая стратегия: ${currentStrategy ? currentStrategy.name : 'Неизвестная'} (ID: ${bot.strategy_id})`);
        console.log(`  Целевая стратегия: ${targetStrategyId === 5 ? approvedStrategy5.name : approvedStrategy9.name} (ID: ${targetStrategyId})`);
        
        // Обновляем стратегию для бота
        await env.DB.prepare(
          "UPDATE bots SET strategy_id = ? WHERE id = ?"
        ).bind(targetStrategyId, bot.id).run();
        
        migrationResults.push({
          bot_id: bot.id,
          bot_name: bot.name,
          from_strategy: currentStrategy ? currentStrategy.name : 'Неизвестная',
          from_strategy_id: bot.strategy_id,
          to_strategy: targetStrategyId === 5 ? approvedStrategy5.name : approvedStrategy9.name,
          to_strategy_id: targetStrategyId
        });
        
        migratedCount++;
        console.log(`  ✅ Перенос завершен`);
      }
      
      // Шаг 5: Удаляем все стратегии, кроме ID 5 и ID 9
      console.log('\n🗑️ Удаление неутвержденных стратегий...');
      
      const strategyIdsToDelete = [];
      const strategiesToDelete = [];
      
      for (const strategy of allStrategiesResult.results) {
        // Пропускаем утвержденные стратегии
        if (strategy.id === 5 || strategy.id === 9) {
          continue;
        }
        
        strategyIdsToDelete.push(strategy.id);
        strategiesToDelete.push({
          id: strategy.id,
          name: strategy.name,
          kind: strategy.kind
        });
      }
      
      console.log(`Будут удалены стратегии (${strategyIdsToDelete.length}):`);
      strategiesToDelete.forEach(s => {
        console.log(`  - ${s.name} (ID: ${s.id}, тип: ${s.kind})`);
      });
      
      // Удаляем стратегии
      if (strategyIdsToDelete.length > 0) {
        await env.DB.prepare(
          "DELETE FROM strategies WHERE id IN (" + strategyIdsToDelete.join(',') + ")"
        ).run();
        
        console.log(`\n✅ Удалено ${strategyIdsToDelete.length} стратегий`);
      }
      
      // Шаг 6: Финальная проверка
      console.log('\n✅ Финальная проверка...');
      
      const finalStrategiesResult = await env.DB.prepare(
        "SELECT id, name, kind, description, is_active FROM strategies ORDER BY id"
      ).all();
      
      const finalBotsResult = await env.DB.prepare(
        "SELECT id, name, strategy_id, is_active FROM bots ORDER BY id"
      ).all();
      
      console.log(`\n📊 Итоговое состояние:`);
      console.log(`- Стратегий: ${finalStrategiesResult.results.length}`);
      console.log(`- Ботов: ${finalBotsResult.results.length}`);
      console.log(`- Перенесено ботов: ${migratedCount}`);
      
      console.log(`\n🎯 Оставленные стратегии:`);
      finalStrategiesResult.results.forEach(s => {
        console.log(`  - ${s.name} (ID: ${s.id}, тип: ${s.kind})`);
      });
      
      console.log(`\n🤖 Боты с утвержденными стратегиями:`);
      for (const bot of finalBotsResult.results) {
        const strategy = finalStrategiesResult.results.find(s => s.id === bot.strategy_id);
        console.log(`  - ${bot.name}: ${strategy ? strategy.name : 'Неизвестная стратегия'} (ID: ${bot.strategy_id})`);
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Гарантия использования утвержденных стратегий завершена",
        original_strategies: allStrategiesResult.results.length,
        final_strategies: finalStrategiesResult.results.length,
        original_bots: allBotsResult.results.length,
        final_bots: finalBotsResult.results.length,
        migrated_bots: migratedCount,
        approved_strategies: {
          strategy_5: approvedStrategy5,
          strategy_9: approvedStrategy9
        },
        final_strategies_list: finalStrategiesResult.results,
        migration_results: migrationResults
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