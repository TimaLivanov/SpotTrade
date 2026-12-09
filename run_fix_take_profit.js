// Скрипт для запуска fix_take_profit через HTTP запрос
const workerUrl = 'https://spot-trader-production.geniy-2012.workers.dev';

async function runFixTakeProfit() {
  try {
    console.log('Запуск скрипта установки take-profit...');
    
    const response = await fetch(workerUrl + '/fix_take_profit', {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
      }
    });
    
    if (!response.ok) {
      throw new Error(`HTTP error! status: ${response.status}`);
    }
    
    const result = await response.json();
    console.log('Результат:');
    console.log(JSON.stringify(result, null, 2));
    
  } catch (error) {
    console.error('Ошибка:', error);
  }
}

runFixTakeProfit();