// Скрипт для прямого тестирования API стратегий
export default {
  async fetch(request, env, ctx) {
    try {
      console.log("🧪 Прямое тестирование API стратегий...");
      
      // Тест 1: Проверка API /api/v1/strategies
      console.log("\n1. Тест API /api/v1/strategies...");
      try {
        const response = await fetch(`${env.API_BASE_URL || 'http://localhost:8000'}/api/v1/strategies`);
        const data = await response.json();
        
        console.log(`Статус ответа: ${response.status}`);
        console.log(`Количество стратегий: ${data.length || 0}`);
        
        // Проверяем, что возвращаются только нужные стратегии
        const approvedStrategies = data.filter(s => s.id === 5 || s.id === 9);
        const otherStrategies = data.filter(s => s.id !== 5 && s.id !== 9);
        
        console.log(`Утвержденные стратегии (ID 5, 9): ${approvedStrategies.length}`);
        console.log(`Другие стратегии: ${otherStrategies.length}`);
        
        if (approvedStrategies.length === 2 && otherStrategies.length === 0) {
          console.log("✅ API возвращает только две утвержденные стратегии");
          
          // Выводим детали утвержденных стратегий
          approvedStrategies.forEach(strategy => {
            console.log(`  - ID ${strategy.id}: ${strategy.name} (${strategy.kind})`);
          });
        } else {
          console.log("❌ API возвращает неправильный список стратегий");
          
          if (otherStrategies.length > 0) {
            console.log("Лишние стратегии:");
            otherStrategies.forEach(strategy => {
              console.log(`  - ID ${strategy.id}: ${strategy.name} (${strategy.kind})`);
            });
          }
          
          if (approvedStrategies.length < 2) {
            console.log("Не хватает утвержденных стратегий:");
            if (!approvedStrategies.find(s => s.id === 5)) {
              console.log("  - Отсутствует стратегия ID 5");
            }
            if (!approvedStrategies.find(s => s.id === 9)) {
              console.log("  - Отсутствует стратегия ID 9");
            }
          }
        }
        
      } catch (error) {
        console.error("❌ Ошибка при тестировании API:", error);
      }
      
      // Тест 2: Проверка конкретных стратегий
      console.log("\n2. Тест конкретных стратегий...");
      
      const testStrategies = [5, 9];
      for (const id of testStrategies) {
        try {
          const response = await fetch(`${env.API_BASE_URL || 'http://localhost:8000'}/api/v1/strategies/${id}`);
          const data = await response.json();
          
          if (response.ok) {
            console.log(`✅ Стратегия ID ${id}: ${data.name} (${data.kind})`);
          } else {
            console.log(`❌ Стратегия ID ${id} не найдена (статус: ${response.status})`);
          }
        } catch (error) {
          console.error(`❌ Ошибка при проверке стратегии ID ${id}:`, error);
        }
      }
      
      // Тест 3: Проверка несуществующей стратегии
      console.log("\n3. Тест несуществующей стратегии...");
      try {
        const response = await fetch(`${env.API_BASE_URL || 'http://localhost:8000'}/api/v1/strategies/999`);
        const data = await response.json();
        
        if (response.status === 404) {
          console.log("✅ Несуществующая стратегия правильно возвращает 404");
        } else {
          console.log(`❌ Несуществующая стратегия возвращает статус: ${response.status}`);
        }
      } catch (error) {
        console.error("❌ Ошибка при проверке несуществующей стратегии:", error);
      }
      
      return new Response(JSON.stringify({
        success: true,
        message: "Тест API стратегий завершен",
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