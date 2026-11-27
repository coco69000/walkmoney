// ignore_for_file: constant_identifier_names

import 'package:flutter/material.dart';

// --- Palette de couleurs principale ---
const Color primaryGreen = Color(0xFF388E3C);
const Color lightGreen = Color(0xFFA5D6A7);
const Color defisScreenBackground = Color(0xFFF5F5F5);
const Color defisCardBackground = Color(0xFFE6F5E6);
const Color defisProgressFilled = Color(0xFF4CAF50);
const Color defisProgressEmpty = Color(0xFFD0D0D0);
const Color defisPrimaryButton = Color(0xFF4CAF50);
const Color defisSecondaryButton = Color(0xFFE0E0E0);
const Color defisSecondaryButtonText = Color(0xFF757575);
const Color accentGold = Color(0xFFFFB300);
const Color backgroundGrey = Color(0xFFF5F5F5);
const Color cardWhite = Color(0xFFFFFFFF);
const Color textDark = Color(0xFF212121);
const Color textGrey = Color(0xFF757575);

// --- Constantes Métier & Navigation ---
const double STAY_ZONE_TOLERANCE_METERS = 15.0;
const double LOCATION_DISTANCE_FILTER_METERS = 2.0;
const double MAX_WALK_SPEED_KMH = 12.0;
const double MAX_BIKE_SPEED_KMH = 55.0;
const double MAX_CAR_SUSPECT_SPEED_KMH = 70.0;
const double MAX_VEHICLE_SPEED_VIOLATION_KMH = 80.0;
const double WARNING_SPEED_THRESHOLD_KMH = 60.0;
const int MAX_LEVEL = 50;
const int VIP_UNLOCK_LEVEL = 30;

// --- Helpers Lames décimales (précision 2 décimales pour multiplicateurs ex: x1.01) ---
double roundLames(num value) {
  final double d = value.toDouble();
  if (d.isNaN || d.isInfinite) return 0.0;
  return (d * 100.0).roundToDouble() / 100.0;
}

String formatLames(num value) {
  final double rounded = roundLames(value);
  if ((rounded - rounded.roundToDouble()).abs() < 0.005) {
    return rounded.round().toString();
  }
  return rounded.toStringAsFixed(2);
}
