// Основной скрипт для организации стратегий - оставляем только две утвержденные
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🎯 Организация стратегий - оставляем только две утвержденные...");
      
      // Шаг 1: Получаем текущее состояние
      console.log("\n📋 Шаг 1: Получение текущего состояния...");
      
      // Получаем все стратегии
      const strategiesResult = await env.DB.prepare(
        "SELECT id, name, kind, description, is_active FROM strategies ORDER BY id"
      ).all();
      
      console.log(`Найдено стратегий: ${strategiesResult.results.length}`);
      
      if (strategiesResult.results.length === 0) {
        return new Response(JSON.stringify({
          success: true,
          message: "В базе данных нет стратегий"
        }), {
          headers: { 'Content-Type': 'application/json' }
        });
      }
      
      // Определяем, какие стратегии являются утвержденными
      const classicStrategy = strategiesResult.results.find(s => 
        s.name.includes('Classic') || 
        s.name.includes('Основная') || 
        s.name.includes('Classic') ||
        (s.kind === 'classic' && s.is_active)
      );
      
      const adaptiveStrategy = strategiesResult.results.find(s => 
        s.name.includes('Adaptive') || 
        s.name.includes('Экспериментальная') || 
        s.name.includes('Adaptive') ||
        (s.kind === 'adaptive' && s.is_active)
      );
      
      console.log('\n🎯 Текущие утвержденные стратегии:');
      if (classicStrategy) {
        console.log(`  ✅ Classic/Основная: ${classicStrategy.name} (ID: ${classicStrategy.id})`);
      } else {
        console.log(`  ❌ Classic/Основная стратегия не найдена`);
      }
      
      if (adaptiveStrategy) {
        console.log(`  ✅ Adaptive/Экспериментальная: ${adaptiveStrategy.name} (ID: ${adaptiveStrategy.id})`);
      } else {
        console.log(`  ❌ Adaptive/Экспериментальная стратегия не найдена`);
      }
      
      // Шаг 2: Создаем недостающие утвержденные стратегии
      console.log("\n🔧 Шаг 2: Создание недостающих стратегий...");
      
      if (!classicStrategy) {
        console.log('\nСоздание Classic/Основной стратегии...');
        const classicResult = await env.DB.prepare(
          `INSERT INTO strategies (name, kind, description, params, is_active) 
           VALUES (?, ?, ?, ?, ?) RETURNING *`
        ).bind(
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
        
        classicStrategy = classicResult;
        console.log(`  ✅ Создана: ${classicStrategy.name} (ID: ${classicStrategy.id})`);
      }
      
      if (!adaptiveStrategy) {
        console.log('\nСоздание Adaptive/Экспериментальной стратегии...');
        const adaptiveResult = await env.DB.prepare(
          `INSERT INTO strategies (name, kind, description, params, is_active) 
           VALUES (?, ?, ?, ?, ?) RETURNING *`
        ).bind(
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
        
        adaptiveStrategy = adaptiveResult;
        console.log(`  ✅ Создана: ${adaptiveStrategy.name} (ID: ${adaptiveStrategy.id})`);
      }
      
      // Шаг 3: Получаем всех ботов
      console.log("\n🤖 Шаг 3: Получение списка ботов...");
      const botsResult = await env.DB.prepare(
        "SELECT id, name, strategy_id, is_active FROM bots ORDER BY id"
      ).all();
      
      console.log(`Найдено ботов: ${botsResult.results.length}`);
      
      // Шаг 4: Переносим боты на утвержденные стратегии
      console.log("\n🔄 Шаг 4: Перенос ботов...");
      
      const migrationResults = [];
      let migratedCount = 0;
      
      for (const bot of botsResult.results) {
        const currentStrategy = strategiesResult.results.find(s => s.id === bot.strategy_id);
        
        // Проверяем, нужно ли переносить бота
        if (currentStrategy && 
            !currentStrategy.name.includes('Classic') && 
            !currentStrategy.name.includes('Основная') &&
            !currentStrategy.name.includes('Adaptive') && 
            !currentStrategy.name.includes('Экспериментальная')) {
          
          // Определяем, на какую стратегию переносить
          let targetStrategyId;
          if (currentStrategy && currentStrategy.kind === 'adaptive') {
            // Если текущая стратегия adaptive, переносим на экспериментальную
            targetStrategyId = adaptiveStrategy.id;
          } else {
            // Во всех остальных случаях - на классическую
            targetStrategyId = classicStrategy.id;
          }
          
          console.log(`\n🤖 Перенос бота ${bot.name} (ID: ${bot.id})`);
          console.log(`  Текущая стратегия: ${currentStrategy ? currentStrategy.name : 'Неизвестная'}`);
          console.log(`  Целевая стратегия: ${targetStrategyId === classicStrategy.id ? classicStrategy.name : adaptiveStrategy.name}`);
          
          // Обновляем стратегию для бота
          await env.DB.prepare(
            "UPDATE bots SET strategy_id = ? WHERE id = ?"
          ).bind(targetStrategyId, bot.id).run();
          
          migrationResults.push({
            bot_id: bot.id,
            bot_name: bot.name,
            from_strategy: currentStrategy ? currentStrategy.name : 'Неизвестная',
            to_strategy: targetStrategyId === classicStrategy.id ? classicStrategy.name : adaptiveStrategy.name
          });
          
          migratedCount++;
          console.log(`  ✅ Перенос завершен`);
        }
      }
      
      // Шаг 5: Удаляем неутвержденные стратегии
      console.log("\n🗑️  Шаг 5: Удаление неутвержденных стратегий...");
      
      // Собираем ID стратегий для удаления
      const strategyIdsToDelete = [];
      const strategiesToDelete = [];
      
      for (const strategy of strategiesResult.results) {
        // Пропускаем утвержденные стратегии
        if ((classicStrategy && strategy.id === classicStrategy.id) ||
            (adaptiveStrategy && strategy.id === adaptiveStrategy.id)) {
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
      console.log("\n✅ Шаг 6: Финальная проверка...");
      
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
      
      return new Response(JSON.stringify({
        success: true,
        message: "Организация стратегий завершена",
        original_strategies: strategiesResult.results.length,
        final_strategies: finalStrategiesResult.results.length,
        original_bots: botsResult.results.length,
        final_bots: finalBotsResult.results.length,
        migrated_bots: migratedCount,
        classic_strategy: classicStrategy,
        adaptive_strategy: adaptiveStrategy,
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