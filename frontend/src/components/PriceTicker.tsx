import React, { useState, useEffect } from 'react';
import { TrendingUp, TrendingDown, Minus } from 'lucide-react';
import { Ticker } from '../lib/types';

interface PriceTickerProps {
  tickers: Ticker[];
  symbol?: string;
}

export const PriceTicker: React.FC<PriceTickerProps> = ({ tickers, symbol }) => {
  const [currentTicker, setCurrentTicker] = useState<Ticker | null>(null);
  const [previousPrice, setPreviousPrice] = useState<number | null>(null);
  const [priceDirection, setPriceDirection] = useState<'up' | 'down' | 'neutral'>('neutral');

  useEffect(() => {
    if (!symbol) return;
    
    const ticker = tickers.find(t => t.symbol === symbol);
    if (!ticker) return;

    if (previousPrice !== null) {
      if (ticker.price > previousPrice) {
        setPriceDirection('up');
      } else if (ticker.price < previousPrice) {
        setPriceDirection('down');
      } else {
        setPriceDirection('neutral');
      }
    }

    setPreviousPrice(ticker.price);
    setCurrentTicker(ticker);
  }, [tickers, symbol, previousPrice]);

  if (!currentTicker) {
    return (
      <div className="bg-white rounded-lg shadow p-4">
        <p className="text-gray-500">Загрузка данных...</p>
      </div>
    );
  }

  const formatPrice = (price: number) => {
    return price.toFixed(currentTicker.symbol.includes('BTC') ? 2 : 4);
  };

  const formatChange = (change: number) => {
    return change >= 0 ? `+${change.toFixed(2)}%` : `${change.toFixed(2)}%`;
  };

  const changeColor = currentTicker.change24h >= 0 ? 'text-green-500' : 'text-red-500';

  return (
    <div className="bg-white rounded-lg shadow p-4">
      <div className="flex items-center justify-between mb-2">
        <h3 className="text-lg font-semibold">{currentTicker.symbol}</h3>
        {priceDirection === 'up' && <TrendingUp className="w-5 h-5 text-green-500" />}
        {priceDirection === 'down' && <TrendingDown className="w-5 h-5 text-red-500" />}
        {priceDirection === 'neutral' && <Minus className="w-5 h-5 text-gray-500" />}
      </div>
      
      <div className="space-y-1">
        <div className="flex items-center justify-between">
          <span className="text-sm text-gray-600">Цена:</span>
          <span className="text-xl font-bold">${formatPrice(currentTicker.price)}</span>
        </div>
        
        <div className={`flex items-center justify-between ${changeColor}`}>
          <span className="text-sm text-gray-600">24h:</span>
          <span className="text-sm font-medium">{formatChange(currentTicker.change24h)}</span>
        </div>
        
        <div className="flex items-center justify-between text-sm text-gray-600">
          <span>24h High:</span>
          <span>${formatPrice(currentTicker.high24h)}</span>
        </div>
        
        <div className="flex items-center justify-between text-sm text-gray-600">
          <span>24h Low:</span>
          <span>${formatPrice(currentTicker.low24h)}</span>
        </div>
        
        <div className="flex items-center justify-between text-sm text-gray-600">
          <span>Volume:</span>
          <span>${(currentTicker.volumeQuote24h / 1000000).toFixed(2)}M</span>
        </div>
      </div>
    </div>
  );
};