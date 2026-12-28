// Turbulence strength is EDR, in m^(2/3)/s

#include <MSFS/MSFS.h>
#include <MSFS/MSFS_CommBus.h>
#include <MSFS/MSFS_IO.h>
#include <MSFS/MSFS_Network.h>
#include <MSFS/MSFS_Vars.h>
#include <MSFS/MSFS_WindowsTypes.h>
#include <SimConnect.h>
#undef min
#undef max

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include <algorithm>
#include <map>
#include <string>
#include <vector>

#include <rapidjson/document.h>
#include <rapidjson/stringbuffer.h>
#include <rapidjson/writer.h>

namespace
{
	const double PI = 3.14159265358979323846;
	const double DEG = PI / 180.0;
	const double G = 9.80665;
	const double FT = 0.3048;
	const double EARTH_RADIUS_M = 6371000.0;

	const double CELL_DEG = 0.5;
	const double FETCH_TIMEOUT_S = 25;
	const double FETCH_GAP_S = 5;
	const double FETCH_RETRY_S = 60;
	const double AHEAD_GAP_S = 10;
	const int AHEAD_S = 600, AHEAD_STEP_S = 10;
	const size_t AHEAD_BOXES = 64;
	const double NM = 1852;
	const double KT = NM / 3600; // m/s
	const double RADAR_GAP_S = 1;
	const int RADAR_DOWNLOADS = 600;
	const double PAST_LIMIT_S = 24 * 3600.0;
	const double LIVE_WINDOW_S = 600;
	const double TEST_S = 20;
	struct TestLevel { const char* name; double edr; };
	const TestLevel TESTS[] = { { "Light", 0.15 }, { "Moderate", 0.30 }, { "Severe", 0.50 } };
	const double MAX_SIM_RATE = 4;
	const size_t HISTORY = 300;
	const char* const SETTINGS_FILE = "\\work\\openturb.json";
	const char* const REPORT_FILE = "\\work\\openturb-report.txt";
	const char* const VERSION = "1.2.10";
	const size_t MAX_REPORT = 16000, MAX_EVENTS = 12;

	struct Source
	{
		const char* model;
		const char* name;
		const char* region;
		double km;
		double south, north, west, east;
		// Ellrod index, in 1e-7/s^2
		double typical;
	};

	const Source SOURCES[] = {
		{ "ukmo_uk_deterministic_2km", "Met Office UK", "UK and Ireland", 2, 49.0, 60.5, -10.5, 1.8, 15.7 },
		{ "icon_d2", "DWD ICON-D2", "Central Europe", 2, 43.4, 57.8, -3.6, 20.0, 14.4 },
		{ "meteofrance_arome_france", "Meteo-France AROME", "Western Europe", 2.5, 37.6, 55.2, -11.8, 15.8, 14.4 },
		{ "icon_eu", "DWD ICON-EU", "Europe", 7, 29.8, 70.2, -23.2, 44.8, 11.0 },
		{ "gfs_hrrr", "NOAA HRRR", "United States", 3, 24.0, 49.5, -125.0, -67.0, 13.2 },
		{ "gem_hrdps_continental", "Canada HRDPS", "Canada", 2.5, 43.0, 65.0, -135.0, -55.0, 11.3 },
		{ "jma_msm", "JMA MSM", "Japan and Korea", 5, 22.8, 47.2, 120.2, 149.6, 10.1 },
		{ "icon_global", "DWD ICON Global", "Worldwide", 11, -90, 90, -180, 180, 9.1 },
		{ "gfs_global", "NOAA GFS", "Worldwide", 25, -90, 90, -180, 180, 12.8 },
	};
	const int SOURCE_COUNT = sizeof(SOURCES) / sizeof(SOURCES[0]);

	const int PRESSURES[] = { 1000, 925, 850, 700, 600, 500, 400, 300, 250, 200, 150 };
	const int LEVELS = sizeof(PRESSURES) / sizeof(PRESSURES[0]);

	struct Level
	{
		bool ok = false;
		double z = 0;       // metres above mean sea level
		double u = 0, v = 0; // m/s towards east and north
		double t = 0;       // kelvin
	};

	struct Column
	{
		double wind10 = 0, gust10 = 0; // m/s
		double cape = 0;               // J/kg
		double sun = 0;                // W/m^2
		double mixing = 0;             // metres
		double strongest = 1000;       // m/s
		Level level[LEVELS];
	};

	struct Weather
	{
		const Source* source = nullptr;
		double lat0 = 0, lon0 = 0;
		double hour = 0;           // Unix time, seconds
		Column at[4][2];
	};

	struct Aircraft
	{
		double lat = 0, lon = 0;
		double alt = 0, agl = 0; // metres
		double tas = 0;          // m/s
		double density = 1.225;  // kg/m^3
		double mass = 0;         // kg
		double wingArea = 0;     // m^2
		double span = 0;         // m
		double g = 1;
		bool onGround = true;
		bool inCloud = false;
		double rain = 0;         // mm of water per hour
	};

	// EDR
	struct Causes
	{
		double shear = 0;
		double ground = 0;
		double heat = 0;
		double cloud = 0;
		double Total() const { return cbrt(shear * shear * shear + ground * ground * ground + heat * heat * heat + cloud * cloud * cloud); }
	};

	struct Sample { double edr, sent, felt, sim; };

	struct Ahead
	{
		const char* level = "";
		int minutes = 0;
		int known = 0;          // minutes
		int way = 0;
		int ft = 0;
		int down = 0, up = 0;   // feet
		double lat = 0, lon = 0;
	};

	Weather g_weather;
	Weather g_wanted;
	std::vector<int> g_corners;
	bool g_requesting = false;
	bool g_forAhead = false;
	struct { std::vector<double> edr; std::vector<int> ft; } g_route; // EDR every AHEAD_STEP_S, feet every 2 minutes
	std::vector<Weather> g_boxes;
	double g_aheadWait = 0;
	FsNetworkRequestId g_request = 0;
	double g_requestAge = 0;
	double g_fetchWait = 0;
	int g_failures = 0;
	std::string g_fetchError;

	bool g_on = true;
	bool g_scanLine = true;
	std::map<std::string, double> g_intensity;
	std::string g_airframe, g_title;
	bool g_settingsLoaded = false;
	std::string g_saveBuffer, g_loadBuffer;
	bool g_saving = false, g_saveAgain = false;

	bool g_paused = false;
	double g_testLeft = 0;
	const TestLevel* g_test = &TESTS[1];
	Aircraft g_aircraft;
	bool g_flying = false;
	double g_rate = 1;
	const char* g_timeMode = "live";
	double g_weatherTime = 0;
	Causes g_causes;
	double g_groundShare = 1;
	double g_gustShare = 1;
	Ahead g_ahead;
	double g_track = 0, g_groundSpeed = 0; // degrees true, m/s
	double g_steadyTrack = 0, g_climb = 0; // degrees true, m/s
	double g_lastAlt = 0;
	int g_steady = 0; // seconds
	int g_aheadDoubt = 0; // seconds
	double g_edr = 0;

	std::vector<Sample> g_history;
	double g_second = 0;
	double g_sentPeak = 0, g_feltPeak = 0, g_simPeak = 0;
	std::string g_check;
	bool g_stopped = false;

	struct Track
	{
		int n = 0;
		double sum = 0, mean = 0, slow = 0, slowSum = 0;
		void Add(double value, double dt)
		{
			slow = n++ ? slow + (value - slow) * (1 - exp(-2 * PI * dt)) : value;
			sum += value * value;
			mean += value;
			slowSum += slow * slow;
		}
		double Rms() const { return n ? sqrt(std::max(0.0, sum / n - pow(mean / n, 2))) : 0; }
		double Slow() const { return n ? sqrt(std::max(0.0, slowSum / n - pow(mean / n, 2))) : 0; }
	};
	struct TestLog { int frames = 0, pushed = 0; double time = 0, expected = 0; Track sent, felt, wing, knots; double feltPeak = 0, up = 0, upMean = 0, pitch = 0, roll = 0; };
	TestLog g_testLog;
	double g_wing = 0, g_pushTime = 0; // g, seconds
	double g_lastSent = 0, g_expected = 0; // g
	struct { const char* level = ""; double expected = 0, felt = 0; } g_result;
	const char* g_noPush = "none";
	double g_physicsAge = 0;       // seconds
	double g_usual = 0; // g squared
	std::map<std::string, std::string> g_testResults;

	struct Event { double time; std::string text; };
	std::vector<Event> g_events;
	struct { std::string idle = "?", source, check, problem, airframe; } g_noted;
	std::string g_simVersion, g_report;
	const char* g_reportState = "";
	int g_frames = 0;
	double g_fps = 0;

	struct Chop { double mid = 0, fine = 0, slow = 0, smooth = 0; };
	struct Gusts
	{
		double w = 0, v = 0, u = 0, roll = 0, burst = 0, wSmooth = 0, vSmooth = 0, wSlow = 0, vSlow = 0;
		Chop wChop, vChop;
		double uSmooth = 0, uSlow = 0, wSent = 0, vSent = 0, uSent = 0;
		double follow = 0;
		double begun = 0;  // seconds
		void Stop() { wSent = vSent = uSent = follow = begun = 0; }
	};
	Gusts g_gusts;
	uint32_t g_random = 2463534242u;

	HANDLE g_simConnect = 0;
	enum { DEFINE_NAMES = 1 };
	enum { REQUEST_NAMES = 1 };
	enum { EVENT_PAUSE = 1 };
	struct Names { char title[256]; char model[64]; };

	struct AVar { const char* name; const char* unit; FsAVarId id; FsUnitId unitId; };
	enum
	{
		LAT, LON, ALT, AGL, TAS, DENSITY, WEIGHT, WING_AREA, SPAN, GFORCE, ON_GROUND, IN_CLOUD, RAIN, TRACK, GROUND_SPEED, HEADING, SELECTED_ALT,
		SLEW, VEL_X, VEL_Y, VEL_Z, ROT_X, ROT_Y, ROT_Z, WIND_EAST, WIND_UP, WIND_NORTH, AVAR_COUNT
	};
	AVar g_vars[AVAR_COUNT] = {
		{ "PLANE LATITUDE", "degrees" }, { "PLANE LONGITUDE", "degrees" }, { "PLANE ALTITUDE", "meters" },
		{ "PLANE ALT ABOVE GROUND", "meters" }, { "AIRSPEED TRUE", "meters per second" },
		{ "AMBIENT DENSITY", "kilograms per cubic meter" }, { "TOTAL WEIGHT", "kilograms" },
		{ "WING AREA", "square meters" }, { "WING SPAN", "meters" }, { "G FORCE", "gforce" },
		{ "SIM ON GROUND", "bool" }, { "AMBIENT IN CLOUD", "bool" }, { "AMBIENT PRECIP RATE", "millimeters of water" },
		{ "GPS GROUND TRUE TRACK", "degrees" }, { "GROUND VELOCITY", "meters per second" },
		{ "PLANE HEADING DEGREES TRUE", "degrees" }, { "AUTOPILOT ALTITUDE LOCK VAR", "meters" },
		{ "IS SLEW ACTIVE", "bool" },
		{ "VELOCITY BODY X", "feet per second" }, { "VELOCITY BODY Y", "feet per second" }, { "VELOCITY BODY Z", "feet per second" },
		{ "ROTATION VELOCITY BODY X", "radians per second" }, { "ROTATION VELOCITY BODY Y", "radians per second" },
		{ "ROTATION VELOCITY BODY Z", "radians per second" },
		{ "AMBIENT WIND X", "meters per second" }, { "AMBIENT WIND Y", "meters per second" }, { "AMBIENT WIND Z", "meters per second" },
	};
	struct EVar { const char* name; const char* unit; FsEVarId id; FsUnitId unitId; };
	enum { ZULU_TIME, ZULU_DAY, ZULU_YEAR, SIM_RATE, EVAR_COUNT };
	EVar g_evars[EVAR_COUNT] = {
		{ "ZULU TIME", "seconds" }, { "ZULU DAY OF YEAR", "number" }, { "ZULU YEAR", "number" }, { "SIMULATION RATE", "number" },
	};

	double Clamp(double v, double lo, double hi) { return std::max(lo, std::min(hi, v)); }
	double Mix(double a, double b, double t) { return a + (b - a) * t; }
	double Ramp(double v, double lo, double hi)
	{
		const double t = Clamp((v - lo) / (hi - lo), 0, 1);
		return t * t * (3 - 2 * t);
	}

	double Get(int var, double fallback = 0)
	{
		FsVarParamArray none = {};
		double value = 0;
		if (fsVarsAVarGet(g_vars[var].id, g_vars[var].unitId, none, &value) != FS_VAR_ERROR_NONE || !isfinite(value))
			return fallback;
		return value;
	}

	double GetE(int var, double fallback)
	{
		double value = 0;
		if (fsVarsEVarGet(g_evars[var].id, g_evars[var].unitId, &value) != FS_VAR_ERROR_NONE || !isfinite(value))
			return fallback;
		return value;
	}

	double Uniform()
	{
		uint32_t& x = g_random;
		x ^= x << 13;
		x ^= x >> 17;
		x ^= x << 5;
		return (x + 0.5) / 4294967296.0;
	}

	double Normal() { return sqrt(-2 * log(Uniform())) * cos(2 * PI * Uniform()); }

	double UnixTime(int year, int dayOfYear, double seconds)
	{
		const int y = year - 1;
		const double days = 365.0 * y + y / 4 - y / 100 + y / 400 - 719162 + (dayOfYear - 1);
		return days * 86400 + seconds;
	}

	std::string IsoHour(double unixTime)
	{
		const time_t t = (time_t)unixTime;
		tm parts = {};
		gmtime_r(&t, &parts);
		char buf[24];
		strftime(buf, sizeof(buf), "%Y-%m-%dT%H:00", &parts);
		return buf;
	}

	double Intensity()
	{
		const auto it = g_intensity.find(g_airframe);
		return it == g_intensity.end() ? 1.0 : it->second;
	}

	const char* Category(double edr)
	{
		return edr < 0.10 ? "Smooth" : edr < 0.20 ? "Light" : edr < 0.45 ? "Moderate" : "Severe";
	}

	void OnSaved(FsIOFile file, const char*, int, int, void*)
	{
		if (fsIOHasError(file))
			fprintf(stderr, "[Open Turb] could not save settings: %u\n", (unsigned)fsIOGetLastError(file));
		fsIOClose(file);
		g_saving = false;
	}

	void OnSaveOpened(FsIOFile file, void*)
	{
		if (fsIOHasError(file))
		{
			fprintf(stderr, "[Open Turb] could not open the settings file: %u\n", (unsigned)fsIOGetLastError(file));
			fsIOClose(file);
			g_saving = false;
			return;
		}
		fsIOWrite(file, g_saveBuffer.c_str(), 0, (int)g_saveBuffer.size(), OnSaved, nullptr);
	}

	void Save()
	{
		if (g_saving || !g_settingsLoaded)
		{
			g_saveAgain = true;
			return;
		}
		g_saveAgain = false;
		rapidjson::StringBuffer out;
		rapidjson::Writer<rapidjson::StringBuffer> w(out);
		w.StartObject();
		w.Key("on"); w.Bool(g_on);
		w.Key("scanLine"); w.Bool(g_scanLine);
		w.Key("check"); w.String(g_check.c_str());
		w.Key("tests"); w.StartObject();
		for (const auto& entry : g_testResults)
		{
			w.Key(entry.first.c_str());
			w.String(entry.second.c_str());
		}
		w.EndObject();
		w.Key("intensity"); w.StartObject();
		for (const auto& entry : g_intensity)
		{
			w.Key(entry.first.c_str());
			w.Double(entry.second);
		}
		w.EndObject();
		w.EndObject();
		g_saveBuffer = out.GetString();
		g_saving = true;
		if (fsIOOpen(SETTINGS_FILE, FsIOOpenFlag_WRONLY | FsIOOpenFlag_CREAT | FsIOOpenFlag_TRUNC, OnSaveOpened, nullptr) == FS_IO_ERROR_FILE)
			g_saving = false;
	}

	void OnLoaded(FsIOFile file, char* buffer, int, int size, void*)
	{
		if (!fsIOHasError(file) && size > 0)
		{
			rapidjson::Document d;
			d.Parse(buffer, (size_t)size);
			if (!d.HasParseError() && d.IsObject())
			{
				if (d.HasMember("on") && d["on"].IsBool())
					g_on = d["on"].GetBool();
				if (d.HasMember("scanLine") && d["scanLine"].IsBool())
					g_scanLine = d["scanLine"].GetBool();
				if (d.HasMember("intensity") && d["intensity"].IsObject())
					for (const auto& m : d["intensity"].GetObject())
						if (m.value.IsNumber() && !g_intensity.count(m.name.GetString()))
							g_intensity[m.name.GetString()] = Clamp(m.value.GetDouble(), 0, 2);
				if (d.HasMember("tests") && d["tests"].IsObject())
					for (const auto& m : d["tests"].GetObject())
						if (m.value.IsString() && !g_testResults.count(m.name.GetString()))
							g_testResults[m.name.GetString()] = m.value.GetString();
			}
		}
		fsIOClose(file);
		g_settingsLoaded = true;
	}

	void OnLoadOpened(FsIOFile file, void*)
	{
		const unsigned long long size = fsIOHasError(file) ? 0 : fsIOGetFileSize(file);
		if (size == 0 || size > 1000000)
		{
			fsIOClose(file);
			g_settingsLoaded = true;
			return;
		}
		g_loadBuffer.assign((size_t)size + 1, '\0');
		fsIORead(file, &g_loadBuffer[0], 0, (int)size, OnLoaded, nullptr);
	}

	bool Covers(const Source& s, double lat, double lon)
	{
		return lat >= s.south && lat <= s.north && lon >= s.west && lon <= s.east;
	}

	const Source* PickSource(double lat, double lon, int nth)
	{
		for (int i = 0; i < SOURCE_COUNT; i++)
			if (Covers(SOURCES[i], lat, lon) && nth-- == 0)
				return &SOURCES[i];
		return nullptr;
	}

	double WrapLon(double lon) { return lon > 180 ? lon - 360 : lon < -180 ? lon + 360 : lon; }

	bool Inside(const Weather& w, double lat, double lon, double time)
	{
		const double margin = 0.05;
		const double x = WrapLon(lon - w.lon0), y = lat - w.lat0;
		return w.source && x >= -margin && x <= CELL_DEG + margin && y >= -margin && y <= CELL_DEG + margin
			&& time >= w.hour - 60 && time <= w.hour + 3660;
	}

	double NumberAt(const rapidjson::Value& hourly, const char* key, int index, double missing)
	{
		const auto it = hourly.FindMember(key);
		if (it == hourly.MemberEnd() || !it->value.IsArray() || (int)it->value.Size() <= index || !it->value[index].IsNumber())
			return missing;
		return it->value[index].GetDouble();
	}

	double StrongestLow(const Column& c, double ground)
	{
		if (ground < -1000)
			return 1000;
		const double top = ground + 600;
		double strongest = 0;
		const Level* below = nullptr;
		for (const Level& l : c.level)
		{
			if (!l.ok || l.z < ground)
				continue;
			const double speed = hypot(l.u, l.v);
			if (l.z > top)
			{
				const double z = below ? below->z : ground + 10, from = below ? hypot(below->u, below->v) : c.wind10;
				return std::max(strongest, Mix(from, speed, Clamp((top - z) / std::max(1.0, l.z - z), 0, 1)));
			}
			strongest = std::max(strongest, speed);
			below = &l;
		}
		return 1000;
	}

	bool ReadColumn(const rapidjson::Value& hourly, int index, double ground, Column& c)
	{
		c.wind10 = NumberAt(hourly, "wind_speed_10m", index, 0);
		c.gust10 = NumberAt(hourly, "wind_gusts_10m", index, c.wind10 * 1.4);
		c.cape = NumberAt(hourly, "cape", index, 0);
		c.sun = NumberAt(hourly, "shortwave_radiation", index, 0);
		c.mixing = NumberAt(hourly, "boundary_layer_height", index, 0);
		int good = 0;
		for (int i = 0; i < LEVELS; i++)
		{
			char key[48];
			const double none = -1e9;
			snprintf(key, sizeof(key), "geopotential_height_%dhPa", PRESSURES[i]);
			const double z = NumberAt(hourly, key, index, none);
			snprintf(key, sizeof(key), "temperature_%dhPa", PRESSURES[i]);
			const double t = NumberAt(hourly, key, index, none);
			snprintf(key, sizeof(key), "wind_speed_%dhPa", PRESSURES[i]);
			const double speed = NumberAt(hourly, key, index, none);
			snprintf(key, sizeof(key), "wind_direction_%dhPa", PRESSURES[i]);
			const double from = NumberAt(hourly, key, index, none);
			Level& l = c.level[i];
			l.ok = z > none && t > none && speed > none && from > none;
			if (!l.ok)
				continue;
			l.z = z;
			l.t = t + 273.15;
			l.u = -speed * sin(from * DEG);
			l.v = -speed * cos(from * DEG);
			good++;
		}
		c.strongest = StrongestLow(c, ground);
		return good >= 7;
	}

	bool ReadWeather(const char* text, size_t size, Weather& w)
	{
		rapidjson::Document d;
		d.Parse(text, size);
		if (d.HasParseError() || (g_corners.size() == 1 ? !d.IsObject() : !d.IsArray() || d.Size() != g_corners.size()))
			return false;
		for (size_t i = 0; i < g_corners.size(); i++)
		{
			const int corner = g_corners[i];
			const rapidjson::Value& place = d.IsArray() ? d[(rapidjson::SizeType)i] : d;
			if (!place.IsObject() || !place.HasMember("hourly") || !place["hourly"].IsObject())
				return false;
			const double ground = place.HasMember("elevation") && place["elevation"].IsNumber() ? place["elevation"].GetDouble() : -1e9;
			for (int hour = 0; hour < 2; hour++)
				if (!ReadColumn(place["hourly"], hour, ground, w.at[corner][hour]))
					return false;
		}
		return true;
	}

	void FetchFailed(const char* why)
	{
		g_requesting = false;
		if (g_forAhead)
		{
			g_aheadWait = FETCH_RETRY_S;
			return;
		}
		g_failures++;
		g_fetchError = why;
		fprintf(stderr, "[Open Turb] %s: %s\n", g_wanted.source ? g_wanted.source->name : "weather", why);
		if (PickSource(g_aircraft.lat, g_aircraft.lon, g_failures))
			g_fetchWait = FETCH_GAP_S;
		else
		{
			g_failures = 0;
			g_fetchWait = FETCH_RETRY_S;
		}
	}

	void UseWanted()
	{
		g_requesting = false;
		g_boxes.push_back(g_wanted);
		if (g_forAhead)
			return;
		g_weather = g_wanted;
		g_failures = 0;
		g_fetchError.clear();
	}

	void OnWeather(FsNetworkRequestId id, int code, void*)
	{
		unsigned char* data = code == 200 ? fsNetworkHttpRequestGetData(id) : nullptr;
		if (!g_requesting || id != g_request)
		{
			free(data);
			return;
		}
		if (!data)
		{
			char why[64];
			if (code == 429)
				snprintf(why, sizeof(why), "The free weather service limit was reached");
			else
				snprintf(why, sizeof(why), "The weather service did not answer (code %d)", code);
			FetchFailed(why);
			if (code == 429)
				g_fetchWait = FETCH_RETRY_S;
			return;
		}
		const bool ok = ReadWeather((const char*)data, fsNetworkHttpRequestGetDataSize(id), g_wanted);
		free(data);
		if (!ok)
		{
			FetchFailed("No usable weather for this position");
			return;
		}
		UseWanted();
	}

	bool CopyCorner(double lat, double lon, int corner)
	{
		for (const Weather& w : g_boxes)
			if (w.source == g_wanted.source && w.hour == g_wanted.hour)
				for (int i = 0; i < 4; i++)
					if (fabs(w.lat0 + (i >> 1) * CELL_DEG - lat) < 0.01 && fabs(WrapLon(w.lon0 + (i & 1) * CELL_DEG - lon)) < 0.01)
					{
						for (int hour = 0; hour < 2; hour++)
							g_wanted.at[corner][hour] = w.at[i][hour];
						return true;
					}
		return false;
	}

	void Fetch(double lat, double lon, double time, bool ahead = false)
	{
		const Source* source = PickSource(lat, lon, ahead ? 0 : g_failures);
		if (ahead && g_weather.source && source == PickSource(g_aircraft.lat, g_aircraft.lon, 0) && Covers(*g_weather.source, lat, lon))
			source = g_weather.source;
		if (!source)
		{
			g_failures = 0;
			return;
		}
		g_forAhead = ahead;
		g_wanted = Weather();
		g_wanted.source = source;
		g_wanted.lat0 = Clamp(floor(lat / CELL_DEG) * CELL_DEG, -90, 90 - CELL_DEG);
		g_wanted.lon0 = floor(lon / CELL_DEG) * CELL_DEG;
		g_wanted.hour = floor(time / 3600) * 3600;

		std::string lats, lons;
		g_corners.clear();
		for (int corner = 0; corner < 4; corner++)
		{
			const double y = g_wanted.lat0 + (corner >> 1) * CELL_DEG, x = WrapLon(g_wanted.lon0 + (corner & 1) * CELL_DEG);
			if (CopyCorner(y, x, corner))
				continue;
			char text[16];
			snprintf(text, sizeof(text), "%s%.2f", g_corners.empty() ? "" : ",", y);
			lats += text;
			snprintf(text, sizeof(text), "%s%.2f", g_corners.empty() ? "" : ",", x);
			lons += text;
			g_corners.push_back(corner);
		}
		if (g_corners.empty())
		{
			UseWanted();
			return;
		}
		char head[320];
		snprintf(head, sizeof(head),
			"https://api.open-meteo.com/v1/forecast?latitude=%s&longitude=%s"
			"&models=%s&wind_speed_unit=ms&timezone=GMT&start_hour=%s&end_hour=%s",
			lats.c_str(), lons.c_str(), source->model, IsoHour(g_wanted.hour).c_str(), IsoHour(g_wanted.hour + 3600).c_str());
		std::string url = head;
		url += "&hourly=wind_speed_10m,wind_gusts_10m,cape,shortwave_radiation,boundary_layer_height";
		for (const char* what : { "temperature", "wind_speed", "wind_direction", "geopotential_height" })
			for (const int p : PRESSURES)
				url += std::string(",") + what + "_" + std::to_string(p) + "hPa";

		g_requesting = true;
		g_requestAge = 0;
		(ahead ? g_aheadWait : g_fetchWait) = ahead ? AHEAD_GAP_S : FETCH_GAP_S;
		g_request = fsNetworkHttpRequestGet(url.c_str(), nullptr, OnWeather, nullptr);
		if (g_request == 0)
			FetchFailed("The sim refused the download");
	}

	const Weather* Downloaded(double lat, double lon, double time)
	{
		if (Inside(g_weather, lat, lon, time))
			return &g_weather;
		for (const Weather& w : g_boxes)
			if (Inside(w, lat, lon, time))
				return &w;
		return nullptr;
	}

	void TidyBoxes(double lat, double lon, double time)
	{
		const auto distance = [&](const Weather& w) { return hypot(w.lat0 + CELL_DEG / 2 - lat, WrapLon(w.lon0 + CELL_DEG / 2 - lon) * cos(lat * DEG)); };
		g_boxes.erase(std::remove_if(g_boxes.begin(), g_boxes.end(), [&](const Weather& w) { return time < w.hour - 60 || time > w.hour + 3660 || distance(w) > 6; }), g_boxes.end());
		while (g_boxes.size() > AHEAD_BOXES)
			g_boxes.erase(std::max_element(g_boxes.begin(), g_boxes.end(), [&](const Weather& a, const Weather& b) { return distance(a) < distance(b); }));
	}

	Level Blend(const Level& a, const Level& b, double t)
	{
		if (!a.ok || !b.ok)
			return a.ok ? a : b;
		Level l;
		l.ok = true;
		l.z = Mix(a.z, b.z, t);
		l.u = Mix(a.u, b.u, t);
		l.v = Mix(a.v, b.v, t);
		l.t = Mix(a.t, b.t, t);
		return l;
	}

	Column Blend(const Column& a, const Column& b, double t)
	{
		Column c;
		c.wind10 = Mix(a.wind10, b.wind10, t);
		c.gust10 = Mix(a.gust10, b.gust10, t);
		c.cape = Mix(a.cape, b.cape, t);
		c.sun = Mix(a.sun, b.sun, t);
		c.mixing = Mix(a.mixing, b.mixing, t);
		c.strongest = Mix(a.strongest, b.strongest, t);
		for (int i = 0; i < LEVELS; i++)
			c.level[i] = Blend(a.level[i], b.level[i], t);
		return c;
	}

	struct Local
	{
		Column column;
		double deformation[LEVELS] = {}; // 1/s
		double typical = 10;
	};

	Local LocalWeather(const Weather& w, double lat, double lon, double time)
	{
		const double t = Clamp((time - w.hour) / 3600, 0, 1);
		const double x = Clamp(WrapLon(lon - w.lon0) / CELL_DEG, 0, 1), y = Clamp((lat - w.lat0) / CELL_DEG, 0, 1);
		Column c[4];
		for (int i = 0; i < 4; i++)
			c[i] = Blend(w.at[i][0], w.at[i][1], t);
		Local local;
		local.typical = w.source->typical;
		local.column = Blend(Blend(c[0], c[1], x), Blend(c[2], c[3], x), y);
		const double dy = CELL_DEG * DEG * EARTH_RADIUS_M;
		const double dx = dy * std::max(0.1, cos((w.lat0 + CELL_DEG / 2) * DEG));
		for (int i = 0; i < LEVELS; i++)
		{
			const Level &sw = c[0].level[i], &se = c[1].level[i], &nw = c[2].level[i], &ne = c[3].level[i];
			if (!sw.ok || !se.ok || !nw.ok || !ne.ok)
				continue;
			const double ux = (se.u + ne.u - sw.u - nw.u) / (2 * dx), vx = (se.v + ne.v - sw.v - nw.v) / (2 * dx);
			const double uy = (nw.u + ne.u - sw.u - se.u) / (2 * dy), vy = (nw.v + ne.v - sw.v - se.v) / (2 * dy);
			local.deformation[i] = hypot(ux - vy, vx + uy);
		}
		return local;
	}

	double ShearEdr(const Level& a, const Level& b, int ia, int ib, const Local& local)
	{
		const double dz = b.z - a.z;
		const double shear = hypot(b.u - a.u, b.v - a.v) / dz;
		const double index = shear * 0.5 * (local.deformation[ia] + local.deformation[ib]) / 1e-7;
		const double ellrod = 0.13 * pow(index / local.typical, 0.8);
		const double ka = pow(1000.0 / PRESSURES[ia], 0.2857), kb = pow(1000.0 / PRESSURES[ib], 0.2857);
		const double thetaA = a.t * ka, thetaB = b.t * kb;
		const double stability = std::max(1e-6, 2 * G / (thetaA + thetaB) * (thetaB - thetaA) / dz);
		const double richardson = stability / std::max(1e-8, shear * shear);
		const double breaking = 12.0 * shear * Clamp((2 - richardson) / 1.75, 0, 1);
		return Clamp(std::max(ellrod, breaking), 0, 0.5);
	}

	Causes Diagnose(const Local& local, double alt, double agl)
	{
		Causes causes;
		const Column& c = local.column;

		double below = 0, belowZ = -1e9, above = 0, aboveZ = 1e9;
		int previous = -1;
		for (int i = 0; i < LEVELS; i++)
		{
			if (!c.level[i].ok || (previous >= 0 && c.level[i].z < c.level[previous].z + 50))
				continue;
			if (previous >= 0)
			{
				const double middle = 0.5 * (c.level[previous].z + c.level[i].z);
				const double edr = ShearEdr(c.level[previous], c.level[i], previous, i, local);
				if (middle <= alt) { below = edr; belowZ = middle; }
				else if (aboveZ > 1e8) { above = edr; aboveZ = middle; }
			}
			previous = i;
		}
		if (belowZ > -1e8 && aboveZ < 1e8)
			causes.shear = Mix(below, above, (alt - belowZ) / (aboveZ - belowZ));
		else
			causes.shear = belowZ > -1e8 ? below : above;
		causes.shear *= Ramp(agl, 300, 1500);

		const double height = std::max(10.0, agl);
		const double sunny = Ramp(c.sun, 50, 500);
		const double depth = c.mixing > 0 ? Clamp(c.mixing, 200, 4000) : Mix(500, 1500, sunny);
		const double friction = std::max(0.045 * c.wind10, std::min((c.gust10 - c.wind10) / 7.2, 0.4 / log(600) * c.strongest));
		const double fade = Clamp(1 - height / std::max(depth, 600.0), 0, 1);
		causes.ground = g_groundShare * 1.25 / 1.52 * friction / cbrt(0.4 * height) * fade;

		if (c.sun > 50 && agl < depth * 1.1)
		{
			const double lift = G / 290 * (0.13 * c.sun / 1200);
			causes.heat = cbrt(0.4 * lift) * Clamp((1.1 * depth - agl) / (0.2 * depth), 0, 1);
		}
		return causes;
	}

	double CloudEdr(const Aircraft& a, double cape)
	{
		if (!a.inCloud)
			return 0;
		const double updraught = sqrt(2 * std::max(0.0, cape));
		const double storm = Mix(0.2, 1, Ramp(a.rain, 1, 8));
		const double wet = 1 + 0.5 * Clamp(a.rain / 10, 0, 1);
		return Clamp((0.06 + 0.005 * updraught * storm) * wet, 0, 0.55);
	}

	double Patch(double x, double y, double z)
	{
		const double fx = floor(x), fy = floor(y), fz = floor(z);
		double sum = 0;
		for (int i = 0; i < 8; i++)
		{
			const int ix = i & 1, iy = (i >> 1) & 1, iz = i >> 2;
			uint32_t h = (uint32_t)((int)fx + ix) * 374761393u + (uint32_t)((int)fy + iy) * 668265263u + (uint32_t)((int)fz + iz) * 2147483647u;
			h = (h ^ (h >> 13)) * 1274126177u;
			h ^= h >> 16;
			const double wx = Ramp(ix ? x - fx : 1 - (x - fx), 0, 1), wy = Ramp(iy ? y - fy : 1 - (y - fy), 0, 1);
			const double wz = Ramp(iz ? z - fz : 1 - (z - fz), 0, 1);
			sum += h / 4294967296.0 * wx * wy * wz;
		}
		return sum;
	}

	double Patchiness(const Aircraft& a, double time)
	{
		const double x = a.lon * DEG * EARTH_RADIUS_M * cos(a.lat * DEG) / 10000, y = a.lat * DEG * EARTH_RADIUS_M / 10000;
		const double p = Patch(x + 37 * floor(time / 3600), y, a.alt / 600);
		return Mix(0.35, 1.5, Ramp(p, 0.2, 0.8));
	}

	int Band(double edr) { return (edr >= 0.1) + (edr >= 0.2) + (edr >= 0.45); }

	void ShowAhead(Ahead next)
	{
		const Aircraft& a = g_aircraft;
		const auto minutes = [&](const Ahead& x) {
			const double north = (x.lat - a.lat) * DEG * EARTH_RADIUS_M, east = WrapLon(x.lon - a.lon) * DEG * EARTH_RADIUS_M * cos(a.lat * DEG);
			return std::max(0.0, north * cos(g_track * DEG) + east * sin(g_track * DEG)) / g_groundSpeed / 60;
		};
		const bool same = !strcmp(next.level, g_ahead.level) && next.way == g_ahead.way
			&& abs(next.down - g_ahead.down) <= (next.way ? 1000 : 0) && abs(next.up - g_ahead.up) <= (next.way ? 1000 : 0)
			&& (!*next.level || fabs(minutes(next) - minutes(g_ahead)) < 1);
		g_aheadDoubt = same ? 0 : g_aheadDoubt + 1;
		const int known = next.known;
		if (g_aheadDoubt < 8)
			next = g_ahead;
		else
			g_aheadDoubt = 0;
		next.known = known;
		const double left = *next.level ? minutes(next) : 0;
		next.minutes = left < 0.25 ? 0 : std::max(1, (int)round(left));
		g_ahead = next;
	}

	bool LookAhead(double& needLat, double& needLon, double seconds)
	{
		const Aircraft& a = g_aircraft;
		const double risen = (a.alt - g_lastAlt) / std::max(1.0, seconds) / Clamp(g_rate, 0.25, 16);
		g_lastAlt = a.alt;
		if (fabs(risen) > 120)
			g_climb = 0;
		else
			g_climb += (risen - g_climb) * 0.12;
		const double turned = fabs(WrapLon(g_track - g_steadyTrack));
		g_steady = turned > 5 ? 0 : g_steady + 1;
		if (g_steady == 0)
			g_steadyTrack = g_track;
		g_route.edr.clear();
		g_route.ft.clear();
		if (!g_on || !g_flying || a.onGround || a.agl < 1000 || fabs(a.lat) > 80 || g_groundSpeed < 25 || g_steady < 8 || !g_weather.source)
		{
			g_ahead = Ahead();
			return false;
		}

		const double ground = a.alt - a.agl, selected = Get(SELECTED_ALT);
		const bool there = fabs(selected - a.alt) < 60;
		const int way = there ? 0 : g_climb > 2 ? 1 : g_climb < -2 ? -1 : 0;
		const bool levels = way && (selected - a.alt) * way > 0 && selected > ground;
		const double highest = 45000 * FT;

		struct Place { Local local; Aircraft at; };
		std::vector<Place> path;
		size_t level = way ? SIZE_MAX : 0;
		bool missing = false;
		for (int t = 0; t <= AHEAD_S; t += AHEAD_STEP_S)
		{
			Place p;
			p.at = a;
			if (way)
			{
				p.at.alt = std::min(a.alt + g_climb * t, std::max(highest, a.alt));
				if (levels && (p.at.alt - selected) * way >= 0)
				{
					p.at.alt = selected;
					level = std::min(level, path.size());
				}
			}
			if (p.at.alt - ground < 1000)
				break;
			const double angle = g_groundSpeed * t / EARTH_RADIUS_M / DEG;
			p.at.lat += angle * cos(g_track * DEG);
			p.at.lon = WrapLon(a.lon + angle * sin(g_track * DEG) / cos(a.lat * DEG));
			const Weather* w = Downloaded(p.at.lat, p.at.lon, g_weatherTime);
			if (!w)
			{
				missing = true;
				needLat = p.at.lat;
				needLon = p.at.lon;
				break;
			}
			p.local = LocalWeather(*w, p.at.lat, p.at.lon, g_weatherTime);
			path.push_back(p);
		}
		if (path.empty())
			return missing;
		Ahead next;
		next.known = (int)(path.size() - 1) * AHEAD_STEP_S / 60;
		next.lat = a.lat;
		next.lon = a.lon;

		const double ON_PATH = -1;
		const auto strength = [&](size_t i, double alt) {
			const size_t from = i ? i - 1 : 0, to = std::min(i + 1, path.size() - 1);
			double sum = 0;
			for (size_t k = from; k <= to; k++)
			{
				Aircraft at = path[k].at;
				if (alt != ON_PATH)
					at.alt = alt;
				Causes c = Diagnose(path[k].local, at.alt, at.alt - ground);
				c.shear *= Patchiness(at, g_weatherTime);
				sum += c.Total();
			}
			return sum / (to - from + 1);
		};

		for (size_t i = 0; i < path.size(); i++)
		{
			g_route.edr.push_back(strength(i, ON_PATH));
			if (i * AHEAD_STEP_S % 120 == 0)
				g_route.ft.push_back((int)round(path[i].at.alt / FT / 100) * 100);
		}

		double worst = g_causes.Total();
		size_t start = 0, last = 0;
		for (size_t i = 1; i < path.size(); i++)
		{
			const double edr = g_route.edr[i];
			if (Band(edr) >= 2)
				last = i;
			if (Band(edr) > Band(worst))
			{
				worst = edr;
				start = i;
			}
		}
		if (Band(worst) < 2)
		{
			ShowAhead(next);
			return missing;
		}
		next.level = Category(worst);
		next.lat = path[start].at.lat;
		next.lon = path[start].at.lon;
		next.ft = (int)round(path[start].at.alt / FT / 1000) * 1000;
		if (last < level && way)
		{
			next.way = way;
			if (last + 3 < path.size())
			{
				const double end = path[last + 1].at.alt / FT / 1000;
				(way > 0 ? next.up : next.down) = (int)(way > 0 ? ceil(end) : floor(end)) * 1000;
			}
			ShowAhead(next);
			return missing;
		}
		const double cruise = path.back().at.alt;
		for (int side : { -1, 1 })
			for (int step = 1; step <= 3 && next.known >= 2; step++)
			{
				const int ft = (int)round(cruise / FT / 1000) * 1000 + side * step * 2000;
				if (ft * FT > highest || ft * FT < ground + 1000)
					break;
				bool rough = false;
				for (size_t i = level; i < path.size() && !rough; i++)
					rough = Band(strength(i, ft * FT)) >= 2;
				if (rough)
					continue;
				(side < 0 ? next.down : next.up) = ft;
				break;
			}
		ShowAhead(next);
		return missing;
	}

	struct Radar
	{
		enum { OFF, VERTICAL, HORIZONTAL };
		int mode = OFF, chosen = HORIZONTAL;
		double range = 30, tilt = 0; // nautical miles, degrees up
		bool rangeChosen = false;
		double left = 0; // seconds
		double wait = 0; // seconds
		size_t done = SIZE_MAX;
		std::string cells;
		Aircraft from;
		double track = 0, time = 0;
		int way = 0;
		double low = 0, tall = 0; // metres
		std::vector<double> ground; // metres
		double lowest = 0; // metres
		const char* off = "ground";
		bool hurry = false;
		bool need = false;
		double needLat = 0, needLon = 0;
		int downloads = 0;
	};
	Radar g_radar;
	const int RADAR_STEPS = 48;
	const int RADAR_HEIGHTS = 41;
	const int RADAR_BEARINGS = 41;
	const double RADAR_ANGLE = 45; // degrees
	const char UNKNOWN = '!', UNDERGROUND = '~';

	struct Terrain
	{
		double lat = 0, lon = 0, track = 0, range = 0, half = 0; // range in metres
		int rays = 0, steps = 0;
		std::vector<float> m;
		float At(int ray, int step) const { return m[(size_t)ray * steps + step]; }

		bool Find(double at, double on, double& height) const
		{
			if (!rays)
				return false;
			const double north = (at - lat) * DEG * EARTH_RADIUS_M, east = WrapLon(on - lon) * DEG * EARTH_RADIUS_M * cos(lat * DEG);
			const double away = hypot(north, east), step = away / range * (steps - 1);
			if (step > steps - 0.5)
				return false;
			double side = WrapLon(atan2(east, north) / DEG - track);
			if (step < 1.5 && fabs(side) > half)
				side = 0;
			if (rays == 1 ? fabs(side) > 90 || away * sin(fabs(side) * DEG) > std::max(1000.0, 0.05 * away) : fabs(side) > half + 3)
				return false;
			const double ray = rays == 1 ? 0 : Clamp((side + half) / (2 * half) * (rays - 1), 0, rays - 1);
			const int s0 = std::min((int)step, steps - 2), r0 = std::max(0, std::min((int)ray, rays - 2)), r1 = std::min(r0 + 1, rays - 1);
			const double s = Clamp(step - s0, 0, 1);
			height = Mix(Mix(At(r0, s0), At(r0, s0 + 1), s), Mix(At(r1, s0), At(r1, s0 + 1), s), Clamp(ray - r0, 0, 1));
			return true;
		}
	};
	Terrain g_terrain;
	const char* g_terrainState = "none received";

	void ReceiveTerrain(const rapidjson::Document& d)
	{
		const auto number = [&](const char* key) { return d.HasMember(key) && d[key].IsNumber() ? d[key].GetDouble() : NAN; };
		Terrain t;
		t.lat = number("lat");
		t.lon = number("lon");
		t.track = number("track");
		t.range = number("range") * NM;
		t.half = number("half");
		const double rays = number("rays");
		if (!isfinite(t.lat + t.lon + t.track) || !(t.range > 1000 && t.range < 200000) || !(rays >= 1 && rays <= 91) || !(t.half >= 0 && t.half <= 90)
			|| (rays > 1 && t.half < 1) || !d.HasMember("m") || !d["m"].IsArray() || d["m"].Size() % (int)rays || d["m"].Size() / (int)rays < 2 || d["m"].Size() > 10000)
		{
			g_terrainState = "not understood";
			return;
		}
		t.rays = (int)rays;
		t.steps = (int)d["m"].Size() / t.rays;
		float lowest = 1e9f, highest = -1e9f;
		for (const auto& value : d["m"].GetArray())
		{
			const double m = value.IsNumber() ? value.GetDouble() : NAN;
			if (!(m > -600 && m < 9500))
			{
				g_terrainState = "not understood";
				return;
			}
			t.m.push_back((float)m);
			lowest = std::min(lowest, (float)m);
			highest = std::max(highest, (float)m);
		}
		const Aircraft& a = g_aircraft;
		double here = 0;
		const double below = a.alt - a.agl;
		if (!g_flying || !t.Find(a.lat, a.lon, here) || fabs(here - below) > 600 || (highest - lowest < 1 && fabs(here - below) > 60))
		{
			g_terrainState = "did not match the ground below";
			return;
		}
		Radar& r = g_radar;
		double known = 0;
		const double angle = 0.8 * r.range * NM / EARTH_RADIUS_M / DEG, way = (g_track + (t.rays > 1 ? 0.8 * t.half : 0)) * DEG;
		const bool isNew = !g_terrain.Find(a.lat + angle * cos(way), a.lon + angle * sin(way) / cos(a.lat * DEG), known);
		g_terrain = t;
		g_terrainState = "in use";
		if (isNew)
		{
			r.done = SIZE_MAX;
			r.wait = 0;
			r.hurry = true;
		}
	}

	double GroundAt(const Radar& r, double lat, double lon)
	{
		double height = 0;
		const bool fits = r.mode == Radar::VERTICAL || g_terrain.rays > 1;
		return fits && g_terrain.Find(lat, lon, height) ? height : r.from.alt - r.from.agl;
	}

	const int GROUND_STEPS = 96;
	std::vector<double> GroundAhead(const Radar& r)
	{
		std::vector<double> heights;
		for (int i = 0; i <= GROUND_STEPS; i++)
		{
			const double angle = r.range * NM * i / GROUND_STEPS / EARTH_RADIUS_M / DEG;
			double height = 0;
			if (!g_terrain.Find(r.from.lat + angle * cos(r.track * DEG), r.from.lon + angle * sin(r.track * DEG) / cos(r.from.lat * DEG), height))
				return {};
			heights.push_back(height);
		}
		return heights;
	}

	void SetRadarHeights()
	{
		Radar& r = g_radar;
		r.way = g_climb > 2.5 ? 1 : g_climb < -2.5 ? -1 : fabs(g_climb) < 1 ? 0 : r.way;
		r.tall = (r.range <= 15 ? 10000 : r.range <= 30 ? 20000 : 30000) * FT;
		r.ground = GroundAhead(r);
		r.lowest = r.from.alt - r.from.agl;
		for (const double height : r.ground)
			r.lowest = std::min(r.lowest, height);
		r.low = r.from.alt - r.tall * (r.way > 0 ? 0.25 : r.way < 0 ? 0.75 : 0.5);
		r.low = std::min(r.low, std::max(52000 * FT, r.from.alt + 2000 * FT) - r.tall);
		r.low = std::max(r.low, r.lowest - 0.05 * r.tall);
	}

	void SendRadar()
	{
		const Radar& r = g_radar;
		const Aircraft& a = r.from;
		const bool vertical = r.mode == Radar::VERTICAL;
		rapidjson::StringBuffer out;
		rapidjson::Writer<rapidjson::StringBuffer> w(out);
		w.StartObject();
		w.Key("mode"); w.String(vertical ? "vertical" : "horizontal");
		w.Key("range"); w.Double(r.range);
		w.Key("tilt"); w.Double(r.tilt);
		w.Key("lat"); w.Double(a.lat);
		w.Key("lon"); w.Double(a.lon);
		w.Key("altFt"); w.Int((int)round(a.alt / FT));
		w.Key("lowFt"); w.Int((int)round(r.low / FT));
		w.Key("highFt"); w.Int((int)round((r.low + r.tall) / FT));
		w.Key("angle"); w.Double(RADAR_ANGLE);
		w.Key("track"); w.Int((int)round(r.track));
		w.Key("steps"); w.Int(RADAR_STEPS);
		w.Key("across"); w.Int(vertical ? RADAR_HEIGHTS : RADAR_BEARINGS);
		w.Key("loading"); w.Bool(g_on && r.need && r.downloads < RADAR_DOWNLOADS && (!vertical || a.agl < 1000 || g_requesting));
		w.Key("limited"); w.Bool((!vertical || a.agl < 1000) && r.need && r.downloads >= RADAR_DOWNLOADS);
		// EDR in hundredths, from '0' up
		w.Key("cells"); w.String(r.cells.c_str());
		w.Key("path"); w.StartArray();
		const double selected = Get(SELECTED_ALT), climb = fabs(g_climb) < 1 ? 0 : g_climb;
		const bool levels = fabs(selected - a.alt) < 60 || (climb && (selected - a.alt) * climb > 0 && selected > a.alt - a.agl);
		for (int i = 0; i <= 24; i++)
		{
			double alt = a.alt + climb * r.range * NM * i / 24 / std::max(g_groundSpeed, 25.0);
			if (levels && (alt - selected) * climb >= 0)
				alt = fabs(selected - a.alt) < 60 ? a.alt : selected;
			w.Int((int)round(Clamp(alt, r.lowest, std::max(a.alt, 45000 * FT)) / FT));
		}
		w.EndArray();
		w.Key("ground"); w.StartArray();
		if (vertical)
			for (const double height : r.ground)
				w.Int((int)round(height / FT));
		w.EndArray();
		w.EndObject();
		fsCommBusCall("OPENTURB_RADAR", out.GetString(), (unsigned int)out.GetSize() + 1, FsCommBusBroadcast_JS);
	}

	void FetchForRadar()
	{
		Radar& r = g_radar;
		if (g_on && (r.mode == Radar::HORIZONTAL || (r.mode == Radar::VERTICAL && g_aircraft.agl < 1000)) && r.need && r.downloads < RADAR_DOWNLOADS && !g_requesting && g_aheadWait <= 0 && g_fetchWait <= 0
			&& g_weather.source && !g_paused && !Downloaded(r.needLat, r.needLon, g_weatherTime))
		{
			Fetch(r.needLat, r.needLon, g_weatherTime, true);
			g_aheadWait = std::max(g_aheadWait - AHEAD_GAP_S, 0.0) + RADAR_GAP_S;
			r.downloads += (int)g_corners.size();
		}
	}

	const double RADAR_AGL = 150, RADAR_AGL_OFF = 120; // metres

	void UpdateRadar(double dt)
	{
		Radar& r = g_radar;
		r.wait -= dt;
		r.off = g_aircraft.onGround ? "ground" : g_aircraft.agl < (*r.off ? RADAR_AGL : RADAR_AGL_OFF) ? "low" : "";
		if (r.mode == Radar::OFF)
			return;
		if ((r.left -= dt) <= 0 || !g_flying)
		{
			r.mode = Radar::OFF;
			r.need = false;
			r.done = SIZE_MAX;
			return;
		}
		if (*r.off)
		{
			r.need = false;
			r.done = SIZE_MAX;
			r.wait = 0;
			r.hurry = true;
			return;
		}
		const bool vertical = r.mode == Radar::VERTICAL;
		const int across = vertical ? RADAR_HEIGHTS : RADAR_BEARINGS;
		const size_t total = (size_t)RADAR_STEPS * across;
		FetchForRadar();
		if (r.done == SIZE_MAX)
		{
			if (r.need && Downloaded(r.needLat, r.needLon, g_weatherTime))
			{
				r.wait = 0;
				r.hurry = true;
			}
			if (r.wait > 0)
				return;
			if (!r.rangeChosen)
				r.range = g_groundSpeed < 60 ? 15 : g_groundSpeed > 72 ? 30 : r.range; // about 120 and 140 kt
			r.wait = 1.5;
			r.done = 0;
			r.need = false;
			r.cells.assign(total, UNKNOWN);
			r.from = g_aircraft;
			r.track = g_groundSpeed > 15 ? g_track : Get(HEADING);
			r.time = g_weatherTime;
			SetRadarHeights();
		}
		const Aircraft& a = r.from;
		const Weather* box = nullptr;
		Local local;
		double ground = 0;
		const double under = vertical && !r.ground.empty() ? r.tall / (across - 1) : 0;
		int looked = -1;
		for (int n = 0; n < (r.hurry ? 400 : 64) && r.done < total; n++, r.done++)
		{
			const int step = (int)(r.done / across), side = (int)(r.done % across);
			const double away = (step + 0.5) / RADAR_STEPS, across01 = 2.0 * side / (across - 1) - 1;
			Aircraft at = a;
			const double angle = r.range * NM * away / EARTH_RADIUS_M / DEG, way = (r.track + (vertical ? 0 : across01 * RADAR_ANGLE)) * DEG;
			at.lat += angle * cos(way);
			if (fabs(at.lat) > 85)
				continue;
			at.lon = WrapLon(a.lon + angle * sin(way) / cos(a.lat * DEG));
			at.alt = vertical ? r.low + r.tall * side / (across - 1) : std::min(a.alt + tan(r.tilt * DEG) * r.range * NM * away, std::max(a.alt, 52000 * FT));
			const bool isNew = !vertical || looked != step;
			if (isNew)
				ground = GroundAt(r, at.lat, at.lon);
			at.agl = at.alt - ground;
			if (at.agl < -under)
			{
				r.cells[r.done] = UNDERGROUND;
				if (vertical)
					looked = -1;
				continue;
			}
			at.agl = std::max(0.0, at.agl);
			if (isNew)
			{
				looked = step;
				box = Downloaded(at.lat, at.lon, r.time);
				if (box)
					local = LocalWeather(*box, at.lat, at.lon, r.time);
			}
			if (!box)
			{
				if (!r.need)
				{
					r.need = true;
					r.needLat = at.lat;
					r.needLon = at.lon;
				}
				continue;
			}
			Causes c = Diagnose(local, at.alt, at.agl);
			c.shear *= Patchiness(at, r.time);
			r.cells[r.done] = (char)('0' + (int)Clamp(c.Total() * 100, 0, 60));
		}
		if (r.done >= total)
		{
			r.hurry = false;
			SendRadar();
			r.done = SIZE_MAX;
		}
	}

	enum { UNCHECKED, GOOD, OFF };
	struct Axis
	{
		int var;
		const char* name;
		double nudge, wild; // rad/s or ft/s
		int state;
		double scale;
		double last;
	};
	enum { ROLL, SIDE, UP, SPEED, AXES };
	const double ROLL_GUESS = FT;
	Axis g_axes[AXES] = {
		{ ROT_Z, "roll", 0.02, 0.1, UNCHECKED, ROLL_GUESS, 0 },
		{ VEL_X, "side", 0.4, 6, UNCHECKED, 1, 0 }, { VEL_Y, "up", 0.4, 6, UNCHECKED, 1, 0 },
		{ VEL_Z, "speed", 0.4, 6, UNCHECKED, 1, 0 },
	};
	struct Motion { double v[AXES]; };

	enum { NUDGES = 8, MAX_ROUNDS = 24 };
	const double CHECK_AGL = 150; // metres
	const double CHECK_AGAIN_S = 60;
	const int NUDGE[NUDGES] = { 1, -1, -1, 1, -1, 1, 1, -1 };
	struct Fit
	{
		enum { N = 4 };
		int n = 0;
		double xx[N][N] = {}, xy[N] = {}, yy = 0;
		void Add(const double (&x)[N], double y)
		{
			n++;
			yy += y * y;
			for (int i = 0; i < N; i++)
			{
				xy[i] += x[i] * y;
				for (int j = 0; j < N; j++)
					xx[i][j] += x[i] * x[j];
			}
		}
		double Solve(double& doubt) const
		{
			double m[N][N + 2] = {};
			for (int i = 0; i < N; i++)
			{
				for (int j = 0; j < N; j++)
					m[i][j] = xx[i][j];
				m[i][i] += 1e-9 * xx[i][i] + 1e-15;
				m[i][N] = xy[i];
				m[i][N + 1] = i == N - 1;
			}
			for (int i = 0; i < N; i++)
				for (int k = 0; k < N; k++)
					if (k != i)
						for (int j = N + 1; j >= i; j--)
							m[k][j] -= m[k][i] / m[i][i] * m[i][j];
			double left = yy;
			for (int i = 0; i < N; i++)
				left -= m[i][N] / m[i][i] * xy[i];
			doubt = sqrt(std::max(0.0, left / (n - N) * m[N - 1][N + 1] / m[N - 1][N - 1]));
			return m[N - 1][N] / m[N - 1][N - 1];
		}
	};

	struct Check
	{
		int axis = 0, step = 0, rounds = 0;
		int free = 0, watch = 15; // frames
		bool retry = false, wrote = false;
		double base = 0, before = 0;
		double rate = 0, frame = 0;
		double waited = 0, rest = 0; // seconds
		double own = 0;
		double sum = 0, error = 0;
		Fit fit;
	};
	Check g_checking;
	int g_attempts = 0;
	bool g_unsafe = false;
	double g_checkAgain = 0; // seconds
	bool g_pushed = false;

	void DescribeCheck()
	{
		g_check.clear();
		for (const Axis& a : g_axes)
		{
			char text[40];
			if (a.state == GOOD)
				snprintf(text, sizeof(text), "%s x%.4g", a.name, 1 / a.scale);
			else
				snprintf(text, sizeof(text), "%s %s", a.name, a.state == OFF ? "off" : "?");
			g_check += (g_check.empty() ? "" : ", ") + std::string(text);
		}
	}

	void ResetCheck()
	{
		for (Axis& a : g_axes)
		{
			a.state = UNCHECKED;
			a.scale = a.var >= ROT_X ? ROLL_GUESS : 1;
		}
		g_checking = Check();
		g_attempts = 0;
		g_pushed = g_stopped = g_unsafe = false;
		g_checkAgain = 0;
		g_check.clear();
	}

	bool AnyAxis(int state)
	{
		return std::any_of(std::begin(g_axes), std::end(g_axes), [=](const Axis& a) { return a.state == state; });
	}

	bool Write(Axis& a, double value)
	{
		FsVarParamArray none = {};
		a.last = value;
		return fsVarsAVarSet(g_vars[a.var].id, g_vars[a.var].unitId, none, value * a.scale) == FS_VAR_ERROR_NONE;
	}

	double KnownFactor(double measured, double least = 0.8)
	{
		for (double known : { 1.0, 1 / FT, FT, 1 / DEG, DEG })
			for (double sign : { 1.0, -1.0 })
				if (measured / (known * sign) > least && measured / (known * sign) < 1.2)
					return known * sign;
		return 0;
	}

	double Least(const Axis& a) { return a.var >= ROT_X ? 0.65 : 0.8; }

	double LeftFactor(const Axis& a, double measured, double least = 0.8)
	{
		const double left = KnownFactor(measured / a.scale, least) * a.scale;
		return fabs(left - 1) < 1e-9 ? 1 : left;
	}

	void RestartAxis()
	{
		const int axis = g_checking.axis;
		const bool retry = g_checking.retry;
		g_checking = Check();
		g_checking.axis = axis;
		g_checking.retry = retry;
		if (g_axes[axis].var >= ROT_X)
			g_checking.watch = 5;
	}

	void FinishAxis(Axis& a, double measured, bool odd)
	{
		const double factor = LeftFactor(a, measured, odd ? 0.8 : Least(a));
		const int axis = g_checking.axis;
		const bool isSpeed = axis == SPEED;
		if (factor != 0 && factor != 1 && !g_checking.retry && !isSpeed)
		{
			a.scale /= factor;
			Write(a, g_checking.base);
			RestartAxis();
			g_checking.retry = true;
			return;
		}
		if (factor != 1 && (!odd || a.var >= ROT_X) && ++g_attempts < 4)
		{
			RestartAxis();
			g_checking.retry = false;
			a.scale = axis > 0 && g_axes[axis - 1].state == GOOD && a.var < ROT_X && g_axes[axis - 1].var < ROT_X ? g_axes[axis - 1].scale : a.var >= ROT_X ? ROLL_GUESS : 1;
			return;
		}
		g_attempts = 0;
		a.state = factor == 1 ? GOOD : OFF;
		if (a.state == OFF && odd)
			g_unsafe = true;
		fprintf(stderr, "[Open Turb] %s: measured %.4g, %s with factor %.5g\n", a.name, measured, a.state == GOOD ? "good" : "off", 1 / a.scale);
		int next = axis + 1;
		const auto exact = [](const Axis& b) { return b.state == GOOD && b.scale == 1; };
		if (next == SPEED && !(exact(g_axes[SIDE]) && exact(g_axes[UP])))
			g_axes[next++].state = OFF;
		const double own = g_checking.own;
		g_checking = Check();
		g_checking.axis = next;
		if (next < AXES && (g_axes[next].var >= ROT_X) == (a.var >= ROT_X) && a.state == GOOD)
		{
			g_axes[next].scale = a.scale;
			g_checking.own = own;
			g_checking.watch = 5;
		}
		DescribeCheck();
		if (next == AXES)
		{
			if (g_axes[UP].state != GOOD && !g_unsafe)
				g_checkAgain = CHECK_AGAIN_S;
			Save();
		}
	}

	void CheckAxis(const Motion& now, double dt, bool steady)
	{
		Check& c = g_checking;
		Axis& a = g_axes[c.axis];
		const double seen = now.v[c.axis];
		const double bumps = 2.5 * c.own;
		if (c.wrote)
		{
			c.wrote = false;
			const double nudge = NUDGE[c.step] * a.nudge, natural = c.rate * c.frame, error = seen - a.last - natural;
			const double allowed = a.var >= ROT_X ? 0.002 + 0.3 * dt : 0.1 + 10 * dt;
			c.frame = dt;
			c.before = seen;
			if (fabs(seen - a.last) > std::max(a.wild, bumps))
			{
				const double ratio = fabs(a.last) > 1e-6 ? (seen - natural) / a.last : 0;
				const bool scaled = LeftFactor(a, ratio) != 1 && fabs(ratio) > 0.01;
				if (a.var < ROT_X && (!scaled || !LeftFactor(a, ratio) || c.axis == SPEED || c.retry))
					Write(a, scaled ? c.base / ratio : c.base - (seen - a.last));
				FinishAxis(a, scaled ? ratio : 0, true);
				return;
			}
			if (a.var < ROT_X && c.step % 2 && fabs(error) > std::max(allowed, bumps) && fabs(error / c.error - 1) < 0.1)
			{
				Write(a, seen - 3 * error);
				FinishAxis(a, 0, true);
				return;
			}
			c.error = error;
			c.sum += error;
			c.fit.Add({ 1, c.base, natural, nudge }, seen - c.base);
			if (++c.step < NUDGES)
				return;
			c.step = 0;
			if (++c.rounds < 2)
				return;
			double doubt = 0;
			const double measured = c.fit.Solve(doubt), factor = LeftFactor(a, measured, Least(a));
			const bool even = factor != 1 || fabs(c.sum / c.fit.n) <= allowed;
			const bool guess = factor != 1 && !c.retry && a.var >= ROT_X;
			const bool clear = factor != 0 ? doubt < std::max(0.1 * fabs(factor), guess ? std::min(0.08, 0.3 * fabs(factor)) : 0) && even : doubt < 0.03;
			if (clear || c.rounds >= MAX_ROUNDS)
				FinishAxis(a, clear ? measured : 0, clear && factor == 0 && fabs(measured) > 0.1);
			return;
		}
		if (c.free++)
		{
			c.rate = (seen - c.before) / c.frame;
			c.own = std::max(c.own, fabs(seen - c.before));
		}
		c.before = seen;
		c.frame = dt;
		if (c.free < c.watch || !steady)
			return;
		c.base = seen;
		if (Write(a, seen + NUDGE[c.step] * a.nudge))
			c.wrote = true;
		else
			FinishAxis(a, 0, false);
	}

	// rad/s
	double Spin() { return std::max({ fabs(Get(ROT_X)), fabs(Get(ROT_Y)), fabs(Get(ROT_Z)) }); }

	bool Push(const Motion& add, double dt)
	{
		FsVarParamArray none = {};
		Motion now;
		for (int i = 0; i < AXES; i++)
		{
			const AVar& var = g_vars[g_axes[i].var];
			if (fsVarsAVarGet(var.id, var.unitId, none, &now.v[i]) != FS_VAR_ERROR_NONE || !isfinite(now.v[i]))
			{
				g_noPush = "could not read the motion";
				return false;
			}
		}
		if (g_checking.axis < AXES)
		{
			Check& c = g_checking;
			c.waited += dt;
			c.rest = c.wrote ? 0 : c.rest + dt;
			const bool rolling = c.axis == ROLL && !c.retry && (fabs(now.v[ROLL]) > 0.015 + 0.001 * c.waited || c.rest < 0.12);
			CheckAxis(now, dt, !rolling && Spin() < (g_checking.axis == ROLL ? 0.06 : 0.15));
			return false;
		}
		if (g_pushed)
			for (int i = 0; i < AXES; i++)
			{
				const Axis& a = g_axes[i];
				const double limit = a.var >= ROT_X ? 0.1 + 12 * dt : 3 + 200 * dt;
				if (a.state != GOOD || fabs(now.v[i] - a.last) <= limit)
					continue;
				char text[120];
				snprintf(text, sizeof(text), "stopped: %s expected %.4g, was %.4g (", a.name, a.last, now.v[i]);
				DescribeCheck();
				g_check = text + g_check + ")";
				fprintf(stderr, "[Open Turb] %s\n", g_check.c_str());
				g_stopped = true;
				g_pushed = false;
				g_testLeft = 0;
				Save();
				return false;
			}
		g_wing = g_pushed && g_pushTime > 0 ? ((now.v[UP] - g_axes[UP].last) * FT / g_pushTime - Get(ROT_X) * g_aircraft.tas) / G : 0;
		g_pushTime = dt;
		g_pushed = false;
		if (Spin() > 1)
		{
			g_noPush = "rotating too fast";
			return false;
		}
		for (int i = 0; i < AXES; i++)
			if (g_axes[i].state == GOOD)
				g_pushed |= Write(g_axes[i], now.v[i] + add.v[i]);
		if (!g_pushed)
			g_noPush = "the sim refused the write";
		return g_pushed;
	}

	void Wander(double& value, double dt, double memory)
	{
		const double keep = exp(-dt / memory);
		value = value * keep + sqrt(1 - keep * keep) * Normal();
	}

	const double CHOP_FEEL = 0.15;

	double Limit(double value, double most) { return most * tanh(value / most); }

	double NextChop(Chop& c, double dt, double time, double soften)
	{
		Wander(c.mid, dt, time);
		Wander(c.fine, dt, time / 3);
		const double raw = 0.8 * c.mid + c.fine;
		c.slow += (raw - c.slow) * (1 - exp(-dt / 0.3));
		c.smooth += (raw - c.slow - c.smooth) * soften;
		return c.smooth;
	}

	// g for each m/s
	struct Ride { double real, made; };
	Ride RidePerGust(double speed, double span, double area, double follow, double eddy, double soften, double chopTime, double large, double chop)
	{
		const auto noise = [](double w, double memory) { return 2 / PI * memory / (1 + pow(w * memory, 2)); };
		const auto fast = [](double w, double memory) { return pow(w * memory, 2) / (1 + pow(w * memory, 2)); };
		const double STEP = 1.1;
		double real = 0, made = 0;
		for (double hz = 0.02; hz < 10; hz *= STEP)
		{
			const double w = 2 * PI * hz, wave = w / speed, x = 1.339 * eddy * wave;
			const double g = pow(follow / G, 2) * fast(w, 1 / follow) * w * log(STEP);
			real += g * eddy / (PI * speed) * (1 + 8.0 / 3 * x * x) / pow(1 + x * x, 11.0 / 6) / (1 + PI * wave * area / span) / (1 + wave * span / 3);
			made += g / (1 + pow(w * soften, 2)) * (large * large * noise(w, eddy / speed) * fast(w, 3)
				+ chop * chop * (0.64 * noise(w, chopTime) + noise(w, chopTime / 3)) * fast(w, 0.3));
		}
		return { sqrt(real), sqrt(made) };
	}

	// 1/s
	double Follow(const Aircraft& a)
	{
		const double span = Clamp(a.span, 5, 90), area = Clamp(a.wingArea, 5, 900), aspect = span * span / area;
		const double mach = Clamp(a.tas / 310, 0, 0.85);
		const double liftSlope = 2 * PI * aspect / (aspect * sqrt(1 - mach * mach) + 2);
		return Clamp(a.density * a.tas * liftSlope * area / (2 * Clamp(a.mass, 200, 700000)), 0.01, 3);
	}

	struct SimWind
	{
		bool started = false;
		double last[3] = {}, slow[3] = {}, square[3] = {}; // m/s, and square in (m/s)^2
		double smooth = 0, follow = 0;
		double changes = 0; // per second
		double rideTime = 0, rideSquare = 0; // seconds, g squared
		double windTime = 0, wind = 0, forecast = 0; // seconds, m/s, m/s
		double Ride() const { return rideTime > 0 ? sqrt(rideSquare / (1 - exp(-rideTime / 30))) : 0; }
		double Wind() const { return windTime > 0 ? wind / (1 - exp(-windTime / 60)) : -1; }
		double Forecast() const { return windTime > 0 ? forecast / (1 - exp(-windTime / 60)) : -1; }
	};
	SimWind g_simWind;

	double ForecastWind(const Column& c, double alt, double agl)
	{
		double height = 10, speed = c.wind10;
		if (agl <= height)
			return speed;
		for (const Level& l : c.level)
		{
			const double z = l.z - (alt - agl), here = hypot(l.u, l.v);
			if (!l.ok || z < height + 20)
				continue;
			if (z >= agl)
				return Mix(speed, here, height > 10 ? (agl - height) / (z - height) : log(agl / height) / log(z / height));
			height = z;
			speed = here;
		}
		return -1;
	}

	void CompareWind(const Column& c, double dt)
	{
		SimWind& s = g_simWind;
		const Aircraft& a = g_aircraft;
		const double forecast = ForecastWind(c, a.alt, a.agl);
		if (s.started && !g_paused && dt > 0 && forecast >= 0)
		{
			const double part = 1 - exp(-dt / 60);
			s.windTime += dt;
			s.wind += (hypot(s.slow[0], s.slow[2]) - s.wind) * part;
			s.forecast += (forecast - s.forecast) * part;
		}
		double share = 1;
		if (s.Forecast() > 2) // m/s
			share = Mix(1, Clamp(s.Wind() / s.Forecast(), 0.3, 1), Ramp(s.windTime, 10, 30) * (1 - Ramp(a.agl, 600, 1200)));
		g_groundShare += (share - g_groundShare) * (1 - exp(-dt / 5));
	}

	void MeasureSimWind(double dt)
	{
		SimWind& s = g_simWind;
		const Aircraft& a = g_aircraft;
		const double now[3] = { Get(WIND_EAST, NAN), Get(WIND_UP, NAN), Get(WIND_NORTH, NAN) };
		if (g_paused || dt <= 0)
			return;
		if (!g_flying || a.onGround || a.tas < 15 || !isfinite(now[0] + now[1] + now[2]))
		{
			s = SimWind();
			return;
		}
		const bool jumped = s.started && (fabs(now[0] - s.last[0]) > 25 || fabs(now[1] - s.last[1]) > 25 || fabs(now[2] - s.last[2]) > 25);
		if (!s.started || jumped)
		{
			s = SimWind();
			s.started = true;
			for (int i = 0; i < 3; i++)
				s.last[i] = s.slow[i] = now[i];
			s.smooth = s.follow = now[1];
			return;
		}
		bool changed = false;
		for (int i = 0; i < 3; i++)
		{
			changed = changed || now[i] != s.last[i];
			s.last[i] = now[i];
			s.slow[i] += (now[i] - s.slow[i]) * (1 - exp(-dt / 5));
			s.square[i] += (pow(now[i] - s.slow[i], 2) - s.square[i]) * (1 - exp(-dt / 60));
		}
		s.changes += ((changed ? 1 / dt : 0) - s.changes) * (1 - exp(-dt / 20));
		s.smooth += (now[1] - s.smooth) * (1 - exp(-dt / Clamp(0.5 * a.span / a.tas, 0.02, 0.5)));
		const double follow = Follow(a);
		s.follow += (s.smooth - s.follow) * (1 - exp(-follow * dt));
		const double g = follow * (s.smooth - s.follow) / G;
		g_simPeak = std::max(g_simPeak, fabs(g));
		s.rideTime += dt;
		s.rideSquare += (g * g - s.rideSquare) * (1 - exp(-dt / 30));
	}

	double Shake(const Aircraft& a, double edr, double intensity, double dt)
	{
		const double speed = a.tas;
		const double span = Clamp(a.span, 5, 90);
		const double area = Clamp(a.wingArea, 5, 900);

		const double eddy = Clamp(a.agl, 40, 500);
		double gust = 1.12 * edr * Ramp(edr, 0.05, 0.12) * cbrt(eddy) * intensity; // m/s
		Gusts& n = g_gusts;
		const double pass = eddy / speed;
		Wander(n.w, dt, pass);
		Wander(n.v, dt, pass);
		Wander(n.u, dt, pass);
		Wander(n.roll, dt, Clamp(1.3 * span / speed, 0.05, 2));
		Wander(n.burst, dt, 5);
		const double softTime = Clamp(0.5 * span / speed, 0.02, 0.5), soften = 1 - exp(-dt / softTime);
		n.wSmooth += (n.w - n.wSmooth) * soften;
		n.vSmooth += (n.v - n.vSmooth) * soften;
		const double chopTime = Clamp(std::min(eddy / 8, 50.0) / speed, 0.15, 0.5);
		const double wChop = NextChop(n.wChop, dt, chopTime, soften), vChop = NextChop(n.vChop, dt, chopTime, soften);

		const double follow = Follow(a);

		const double size = sqrt(span / 34);
		const double large = Mix(0.2, 0.8, Ramp(edr, 0.12, 0.5)), chop = CHOP_FEEL * std::min(1.0, size) * Mix(0.72, 1, Ramp(edr, 0.15, 0.3));
		const Ride ride = RidePerGust(speed, span, area, follow, eddy, softTime, chopTime, large, chop);

		const double wanted = gust * ride.real, already = g_simWind.Ride();
		const bool measured = g_testLeft <= 0 && g_simWind.changes > 5 && g_simWind.rideTime > 10 && wanted > 0;
		const double share = measured ? sqrt(std::max(0.0, 1 - pow(already / wanted, 2))) : 1;
		g_gustShare += (share - g_gustShare) * (g_testLeft > 0 ? 1 : 1 - exp(-dt / 2));
		gust *= g_gustShare;

		const double burst = g_testLeft > 0 ? 1 : exp(0.4 * Clamp(n.burst, -2.5, 2.5) - 0.16);
		const double strength = gust * burst * ride.real / ride.made;
		const double w = n.wSmooth * strength * large, v = n.vSmooth * strength * large;

		const double flat = pow(0.177 + 0.823 * Clamp(a.agl / 305, 0.03, 1), -0.4);

		const double SMOOTH_S = 0.7, SLOW_S = 10;
		n.uSmooth += (n.u - n.uSmooth) * (1 - exp(-dt / SMOOTH_S));
		n.uSlow += (n.uSmooth - n.uSlow) * (1 - exp(-dt / SLOW_S));
		const double kept = SLOW_S * sqrt(pass / ((pass + SLOW_S) * (SLOW_S + SMOOTH_S) * (pass + SMOOTH_S)));
		const double u = Limit((n.uSmooth - n.uSlow) / kept * gust * burst * flat, std::min(0.12 * speed, 15.0));

		n.wSlow += (w - n.wSlow) * (1 - exp(-dt / 3));
		n.vSlow += (v - n.vSlow) * (1 - exp(-dt / 3));

		const double low = Ramp(a.agl, 3, 30) * Ramp(n.begun, 0, 3), most = std::min(Mix(0.055, 0.085, Ramp(edr, 0.35, 0.5)) * speed, 20.0), quickest = 90 * dt;
		const double wStep = Clamp(Limit(w - n.wSlow + strength * chop * wChop, most) * low - n.wSent, -quickest, quickest);
		const double vStep = Clamp(Limit((v - n.vSlow + strength * chop * vChop) * flat, most) * 0.7 * low - n.vSent, -quickest, quickest);
		const double uStep = Clamp(u * low - n.uSent, -quickest, quickest);

		const double rollRate = 1.9 * gust / sqrt(eddy * span) * Limit(1.1 * burst * n.roll, 2.5);
		const double roll = Clamp(rollRate / Clamp(0.5 * size, 0.2, 1), -1.2, 1.2);

		Motion add;
		add.v[ROLL] = roll * low * dt;
		add.v[SIDE] = -vStep / FT;
		add.v[UP] = -wStep / FT;
		add.v[SPEED] = uStep / FT;
		g_expected = gust * ride.real * low;
		if (!Push(add, dt) || g_axes[UP].state != GOOD)
		{
			n.Stop();
			return 0;
		}
		n.begun += dt;
		n.wSent += wStep;
		n.vSent += vStep;
		n.uSent += uStep;
		n.follow += (n.wSent - n.follow) * (1 - exp(-follow * dt));
		return follow * (n.wSent - n.follow) / G;
	}

	const char* Idle()
	{
		if (!g_flying) return "Waiting for a flight";
		if (g_paused) return "Paused";
		if (g_physicsAge > 1) return "The sim is not moving the aircraft";
		if (g_testLeft <= 0 && !g_on) return "Turned off";
		if (g_stopped) return "Stopped for safety";
		if (g_checking.axis == AXES && !AnyAxis(GOOD)) return "The sim did not accept the pushes";
		if (g_rate > MAX_SIM_RATE) return "Off above 4x time acceleration";
		if (g_aircraft.onGround) return "On the ground";
		if (g_aircraft.tas < 15) return "Too slow";
		if (g_checking.axis < AXES && g_aircraft.agl < CHECK_AGL) return "Low altitude";
		if (g_testLeft <= 0 && !g_weather.source) return "Waiting for weather data";
		return "";
	}

	void SendStatus()
	{
		rapidjson::StringBuffer out;
		rapidjson::Writer<rapidjson::StringBuffer> w(out);
		const auto number = [&](const char* key, double value, int places) {
			const double scale = pow(10.0, places);
			w.Key(key);
			w.Double(isfinite(value) ? round(value * scale) / scale : 0);
		};
		w.StartObject();
		w.Key("on"); w.Bool(g_on);
		w.Key("scanLine"); w.Bool(g_scanLine);
		w.Key("idle"); w.String(Idle());
		number("test", g_testLeft, 0);
		w.Key("testLevel"); w.String(g_testLeft > 0 ? g_test->name : "");
		w.Key("resultLevel"); w.String(g_result.level);
		number("resultExpected", g_result.expected, 3);
		number("resultFelt", g_result.felt, 3);
		w.Key("aircraft"); w.String(g_title.c_str());
		w.Key("airframe"); w.String(g_airframe.c_str());
		number("intensity", Intensity(), 2);

		w.Key("source"); w.String(g_weather.source ? g_weather.source->name : "");
		w.Key("region"); w.String(g_weather.source ? g_weather.source->region : "");
		number("km", g_weather.source ? g_weather.source->km : 0, 1);
		w.Key("loading"); w.Bool(g_requesting && !g_forAhead);
		w.Key("problem"); w.String(g_fetchError.c_str());
		w.Key("radarOff"); w.String(g_radar.off);
		w.Key("time"); w.String(g_timeMode);
		number("weatherTime", g_weatherTime, 0);

		number("edr", g_edr, 3);
		w.Key("category"); w.String(Category(g_edr));
		number("shear", g_causes.shear, 3);
		number("ground", g_causes.ground, 3);
		number("heat", g_causes.heat, 3);
		number("cloud", g_causes.cloud, 3);
		number("sent", g_history.empty() ? 0 : g_history.back().sent, 3);
		number("felt", g_history.empty() ? 0 : g_history.back().felt, 3);
		number("simGust", g_history.empty() ? 0 : g_history.back().sim, 3);
		// kt
		number("simWindKt", g_simWind.Wind() < 0 ? -1 : g_simWind.Wind() / KT, 0);
		number("forecastWindKt", g_simWind.Forecast() < 0 ? -1 : g_simWind.Forecast() / KT, 0);
		number("groundShare", g_groundShare, 2);
		number("gustShare", *Idle() ? 1 : g_gustShare, 2);
		number("altFt", g_aircraft.alt / FT, 0);
		w.Key("check"); w.String(g_check.c_str());
		w.Key("checking"); w.Bool(!*Idle() && g_checking.axis < AXES);

		w.Key("ahead"); w.String(g_ahead.level);
		number("aheadMinutes", g_ahead.minutes, 0);
		number("aheadKnown", g_ahead.known, 0);
		number("aheadWay", g_ahead.way, 0);
		number("aheadFt", g_ahead.ft, 0);
		number("smoothDownFt", g_ahead.down, 0);
		number("smoothUpFt", g_ahead.up, 0);
		w.Key("route"); w.StartArray();
		for (const double edr : g_route.edr)
			w.Double(round(edr * 1000) / 1000);
		w.EndArray();
		w.Key("routeFt"); w.StartArray();
		for (const int ft : g_route.ft)
			w.Int(ft);
		w.EndArray();

		// EDR every 3,000 ft
		w.Key("profile"); w.StartArray();
		if (g_weather.source && g_flying)
		{
			const Local local = LocalWeather(g_weather, g_aircraft.lat, g_aircraft.lon, g_weatherTime);
			const double ground = g_aircraft.alt - g_aircraft.agl;
			for (int ft = 0; ft <= 45000; ft += 3000)
			{
				const double alt = ft * FT;
				Causes causes;
				if (alt >= ground)
				{
					Aircraft there = g_aircraft;
					there.alt = alt;
					causes = Diagnose(local, alt, alt - ground);
					causes.shear *= Patchiness(there, g_weatherTime);
				}
				w.Double(round(causes.Total() * 1000) / 1000);
			}
		}
		w.EndArray();
		w.EndObject();
		fsCommBusCall("OPENTURB_STATUS", out.GetString(), (unsigned int)out.GetSize() + 1, FsCommBusBroadcast_JS);
	}

	void SendHistory()
	{
		std::string json = "{\"samples\":[";
		char buf[64];
		for (size_t i = 0; i < g_history.size(); i++)
		{
			snprintf(buf, sizeof(buf), "%s[%.3f,%.3f,%.3f,%.3f]", i ? "," : "", g_history[i].edr, g_history[i].sent, g_history[i].felt, g_history[i].sim);
			json += buf;
		}
		json += "]}";
		fsCommBusCall("OPENTURB_HISTORY", json.c_str(), (unsigned int)json.size() + 1, FsCommBusBroadcast_JS);
	}

	void SendDetails()
	{
		rapidjson::StringBuffer out;
		rapidjson::Writer<rapidjson::StringBuffer> w(out);
		w.StartObject();
		w.Key("version"); w.String(VERSION);
		w.Key("sim"); w.String(g_simVersion.c_str());
		w.Key("fps"); w.Int((int)round(g_fps));
		w.Key("rate"); w.Double(isfinite(g_rate) ? g_rate : 1);
		w.Key("report"); w.String(g_reportState);
		// kt, kt, changes per second
		const SimWind& sim = g_simWind;
		w.Key("simWind"); w.StartArray();
		if (sim.started)
			for (const double value : { sqrt(sim.square[1]) / KT, sqrt((sim.square[0] + sim.square[2]) / 2) / KT, sim.changes })
				w.Double(round(value * 10) / 10);
		w.EndArray();
		w.Key("terrain"); w.String(g_terrainState);
		w.Key("tests"); w.StartObject();
		for (const auto& entry : g_testResults)
		{
			w.Key(entry.first.c_str());
			w.String(entry.second.c_str());
		}
		w.EndObject();
		w.Key("events"); w.StartArray();
		for (const Event& e : g_events)
		{
			w.StartArray();
			w.Double(e.time);
			w.String(e.text.c_str());
			w.EndArray();
		}
		w.EndArray();
		w.EndObject();
		fsCommBusCall("OPENTURB_DETAILS", out.GetString(), (unsigned int)out.GetSize() + 1, FsCommBusBroadcast_JS);
	}

	void NoteEvent(const std::string& text)
	{
		if (g_events.size() >= MAX_EVENTS)
			g_events.erase(g_events.begin());
		g_events.push_back({ (double)time(nullptr), text });
	}

	void NoteChanges()
	{
		const auto changed = [](std::string& before, const std::string& now) {
			if (before == now)
				return false;
			before = now;
			return true;
		};
		if (changed(g_noted.airframe, g_airframe))
			NoteEvent("Aircraft: " + g_airframe);
		if (changed(g_noted.source, g_weather.source ? g_weather.source->name : "") && !g_noted.source.empty())
			NoteEvent("Weather from " + g_noted.source);
		if (changed(g_noted.problem, g_fetchError) && !g_fetchError.empty())
			NoteEvent("Weather: " + g_fetchError);
		if (changed(g_noted.check, g_check) && !g_check.empty())
			NoteEvent("Controls: " + g_check);
		const std::string idle = Idle();
		if (idle != "Paused" && changed(g_noted.idle, idle))
			NoteEvent(idle.empty() ? "Turbulence on" : idle);
	}

	void ReportDone(FsIOFile file)
	{
		g_reportState = fsIOHasError(file) ? "failed" : "saved";
		fsIOClose(file);
		SendDetails();
	}

	void OnReportOpened(FsIOFile file, void*)
	{
		if (fsIOHasError(file))
			ReportDone(file);
		else
			fsIOWrite(file, g_report.c_str(), 0, (int)g_report.size(), [](FsIOFile f, const char*, int, int, void*) { ReportDone(f); }, nullptr);
	}

	void SaveReport(const std::string& text)
	{
		if (std::string(g_reportState) == "saving")
			return;
		g_report = text.substr(0, MAX_REPORT);
		g_reportState = "saving";
		if (fsIOOpen(REPORT_FILE, FsIOOpenFlag_WRONLY | FsIOOpenFlag_CREAT | FsIOOpenFlag_TRUNC, OnReportOpened, nullptr) == FS_IO_ERROR_FILE)
			g_reportState = "failed";
	}

	void SaveTestLog()
	{
		TestLog& t = g_testLog;
		if (t.frames == 0)
			return;
		const auto rms = [&](double sum) { return sqrt(sum / t.frames); };
		if (t.time > 8)
		{
			g_result.level = g_test->name;
			g_result.expected = rms(t.expected);
			g_result.felt = t.felt.Rms();
		}
		char text[460];
		snprintf(text, sizeof(text), "%s %.0f%%, %.0f m, %.0f m/s, %.0f m above ground, pushed %d of %d frames (problem: %s), rms: sent %.3f g (slow %.3f), felt %.3f g (slow %.3f, peak %.2f, usually %.3f), wing %.3f g (slow %.3f), expected %.3f g, up %.2f m/s, pitch %.2f deg/s, roll %.2f deg/s, airspeed %.1f kt",
			g_airframe.c_str(), Intensity() * 100, g_aircraft.alt, g_aircraft.tas, g_aircraft.agl, t.pushed, t.frames, g_noPush, t.sent.Rms(), t.sent.Slow(), t.felt.Rms(), t.felt.Slow(), t.feltPeak, sqrt(g_usual), t.wing.Rms(), t.wing.Slow(), rms(t.expected), sqrt(std::max(0.0, t.up / t.frames - pow(t.upMean / t.frames, 2))), rms(t.pitch), rms(t.roll), t.knots.Rms());
		g_testResults[g_test->name] = text;
		t = TestLog();
		Save();
	}

	void OnCommand(const char* buf, unsigned int size, void*)
	{
		const std::string text(buf, strnlen(buf, size));
		rapidjson::Document d;
		d.Parse(text.c_str());
		if (d.HasParseError() || !d.IsObject() || !d.HasMember("cmd") || !d["cmd"].IsString())
			return;
		const std::string cmd = d["cmd"].GetString();
		if (cmd == "history")
		{
			SendHistory();
			return;
		}
		if (cmd == "details" || cmd == "report")
		{
			if (cmd == "report" && d.HasMember("text") && d["text"].IsString())
				SaveReport(d["text"].GetString());
			SendDetails();
			return;
		}
		if (cmd == "power" && d.HasMember("on") && d["on"].IsBool())
		{
			g_on = d["on"].GetBool();
			if (g_on)
				ResetCheck();
			Save();
		}
		else if (cmd == "scanline" && d.HasMember("on") && d["on"].IsBool())
		{
			g_scanLine = d["on"].GetBool();
			Save();
		}
		else if (cmd == "intensity" && d.HasMember("value") && d["value"].IsNumber() && !g_airframe.empty())
		{
			g_intensity[g_airframe] = Clamp(d["value"].GetDouble(), 0, 2);
			Save();
		}
		else if (cmd == "test")
		{
			const std::string level = d.HasMember("level") && d["level"].IsString() ? d["level"].GetString() : "Moderate";
			for (const TestLevel& test : TESTS)
				if (level == test.name)
				{
					SaveTestLog();
					g_test = &test;
					g_testLeft = TEST_S;
					g_result = {};
				}
		}
		else if (cmd == "terrain")
		{
			ReceiveTerrain(d);
			return;
		}
		else if (cmd == "radar")
		{
			Radar& r = g_radar;
			const auto number = [&](const char* key, double fallback, double lo, double hi) {
				return d.HasMember(key) && d[key].IsNumber() ? Clamp(d[key].GetDouble(), lo, hi) : fallback;
			};
			const std::string name = d.HasMember("mode") && d["mode"].IsString() ? d["mode"].GetString() : "";
			const int mode = name == "vertical" ? Radar::VERTICAL : name == "horizontal" ? Radar::HORIZONTAL : r.chosen;
			const double range = number("range", r.range, 5, 60), tilt = number("tilt", r.tilt, -10, 10);
			r.rangeChosen = r.rangeChosen || d.HasMember("range");
			if (mode != r.mode || range != r.range || tilt != r.tilt)
			{
				r.done = SIZE_MAX;
				r.wait = 0;
				r.hurry = true;
				r.need = false;
			}
			r.mode = r.chosen = mode;
			r.range = range;
			r.tilt = tilt;
			r.left = 5;
			return;
		}
		else if (cmd == "stoptest")
			g_testLeft = 0;
		SendStatus();
	}

	void CALLBACK OnSimConnect(SIMCONNECT_RECV* data, DWORD, void*)
	{
		if (data->dwID == SIMCONNECT_RECV_ID_SIMOBJECT_DATA)
		{
			const auto* reply = static_cast<SIMCONNECT_RECV_SIMOBJECT_DATA*>(data);
			if (reply->dwRequestID != REQUEST_NAMES)
				return;
			Names names;
			memcpy(&names, &reply->dwData, sizeof(names));
			names.title[sizeof(names.title) - 1] = 0;
			names.model[sizeof(names.model) - 1] = 0;
			g_title = names.title;
			const std::string airframe = names.model[0] ? names.model : names.title;
			if (airframe != g_airframe)
				ResetCheck();
			g_airframe = airframe;
		}
		else if (data->dwID == SIMCONNECT_RECV_ID_EVENT)
		{
			const auto* event = static_cast<SIMCONNECT_RECV_EVENT*>(data);
			if (event->uEventID == EVENT_PAUSE)
				g_paused = event->dwData != 0;
		}
		else if (data->dwID == SIMCONNECT_RECV_ID_OPEN)
		{
			const auto* sim = static_cast<SIMCONNECT_RECV_OPEN*>(data);
			char text[64];
			snprintf(text, sizeof(text), "%u.%u.%u.%u", (unsigned)sim->dwApplicationVersionMajor, (unsigned)sim->dwApplicationVersionMinor, (unsigned)sim->dwApplicationBuildMajor, (unsigned)sim->dwApplicationBuildMinor);
			g_simVersion = text;
		}
		else if (data->dwID == SIMCONNECT_RECV_ID_EXCEPTION)
			fprintf(stderr, "[Open Turb] SimConnect exception %u\n", (unsigned)static_cast<SIMCONNECT_RECV_EXCEPTION*>(data)->dwException);
	}

	void LogTest(double dt)
	{
		TestLog& t = g_testLog;
		if (g_testLeft <= 0 && g_flying && !g_paused)
			g_usual += (pow(g_aircraft.g - 1, 2) - g_usual) * 0.002;
		if (g_testLeft > 0 && !*Idle() && g_checking.axis == AXES && fabs(g_edr / g_test->edr - 1) < 0.1)
		{
			const double felt = g_aircraft.g - 1, up = Get(VEL_Y) * FT, pitch = Get(ROT_X) / DEG, roll = Get(ROT_Z) / DEG;
			t.frames++;
			t.pushed += g_pushed;
			t.sent.Add(g_lastSent, dt);
			t.wing.Add(g_wing, dt);
			t.knots.Add(g_aircraft.tas * 1.944, dt);
			t.time += dt;
			t.expected += g_expected * g_expected;
			t.felt.Add(felt, dt);
			t.feltPeak = std::max(t.feltPeak, fabs(felt));
			t.up += up * up;
			t.upMean += up;
			t.pitch += pitch * pitch;
			t.roll += roll * roll;
		}
		else if (g_testLeft <= 0)
			SaveTestLog();
	}

	void ReadAircraft()
	{
		Aircraft& a = g_aircraft;
		a.lat = Get(LAT);
		a.lon = Get(LON);
		a.alt = Get(ALT);
		a.agl = Get(AGL);
		a.tas = Get(TAS);
		a.density = Clamp(Get(DENSITY, 1.225), 0.05, 1.6);
		a.mass = Get(WEIGHT, 5000);
		a.wingArea = Get(WING_AREA, 30);
		a.span = Get(SPAN, 15);
		a.g = Get(GFORCE, 1);
		if (a.g == 0)
			a.g = 1;
		a.onGround = Get(ON_GROUND, 1) != 0;
		if (a.agl <= 0 && !a.onGround)
			a.agl = a.alt;
		a.inCloud = Get(IN_CLOUD) != 0;
		a.rain = Get(RAIN);
		g_track = Get(TRACK);
		g_groundSpeed = Get(GROUND_SPEED);
		g_flying = (fabs(a.lat) > 0.01 || fabs(a.lon) > 0.01) && Get(SLEW) == 0;
		g_rate = GetE(SIM_RATE, 1);
	}

	void ChooseTime()
	{
		const double real = (double)time(nullptr);
		const double sim = UnixTime((int)GetE(ZULU_YEAR, 1970), (int)GetE(ZULU_DAY, 1), GetE(ZULU_TIME, 0));
		const double behind = real - sim;
		if (behind > LIVE_WINDOW_S && behind <= PAST_LIMIT_S)
		{
			g_timeMode = "past";
			g_weatherTime = sim;
		}
		else
		{
			g_timeMode = fabs(behind) <= LIVE_WINDOW_S ? "live" : "outside";
			g_weatherTime = real;
		}
	}

	void EverySecond(double seconds)
	{
		Sample s = { g_edr, g_sentPeak, g_feltPeak, g_simPeak };
		g_sentPeak = g_feltPeak = g_simPeak = 0;
		if (g_flying && !g_paused)
		{
			if (g_history.size() >= HISTORY)
				g_history.erase(g_history.begin());
			g_history.push_back(s);
		}
		if (g_saveAgain)
			Save();
		if (g_checkAgain > 0 && !g_paused && --g_checkAgain <= 0)
			ResetCheck();
		NoteChanges();
		double lat = 0, lon = 0;
		if (LookAhead(lat, lon, seconds) && !g_requesting && g_aheadWait <= 0 && g_fetchWait <= 0)
			Fetch(lat, lon, g_weatherTime, true);
		SendStatus();
	}
}

extern "C"
{
	MSFS_CALLBACK void module_init(void)
	{
		for (AVar& v : g_vars)
		{
			v.id = fsVarsGetAVarId(v.name);
			v.unitId = fsVarsGetUnitId(v.unit);
		}
		for (EVar& v : g_evars)
		{
			v.id = fsVarsGetEVarId(v.name);
			v.unitId = fsVarsGetUnitId(v.unit);
		}
		g_random ^= (uint32_t)time(nullptr);
		if (!g_random)
			g_random = 1;

		if (SimConnect_Open(&g_simConnect, "Open Turb", nullptr, 0, 0, 0) == S_OK)
		{
			SimConnect_AddToDataDefinition(g_simConnect, DEFINE_NAMES, "TITLE", nullptr, SIMCONNECT_DATATYPE_STRING256);
			SimConnect_AddToDataDefinition(g_simConnect, DEFINE_NAMES, "ATC MODEL", nullptr, SIMCONNECT_DATATYPE_STRING64);
			SimConnect_RequestDataOnSimObject(g_simConnect, REQUEST_NAMES, DEFINE_NAMES, SIMCONNECT_OBJECT_ID_USER, SIMCONNECT_PERIOD_SECOND);
			SimConnect_SubscribeToSystemEvent(g_simConnect, EVENT_PAUSE, "Pause_EX1");
			SimConnect_CallDispatch(g_simConnect, OnSimConnect, nullptr);
		}
		else
		{
			g_simConnect = 0;
			fprintf(stderr, "[Open Turb] could not open SimConnect; settings per aircraft will not work\n");
		}

		if (fsIOOpen(SETTINGS_FILE, FsIOOpenFlag_RDONLY, OnLoadOpened, nullptr) == FS_IO_ERROR_FILE)
			g_settingsLoaded = true;
		if (!fsCommBusRegister("OPENTURB_COMMAND", OnCommand))
			fprintf(stderr, "[Open Turb] could not register OPENTURB_COMMAND\n");
		else
			fprintf(stderr, "[Open Turb] module ready\n");
	}

	MSFS_CALLBACK void module_pre_sim_physics_update(float dTime)
	{
		const double dt = Clamp(dTime, 0, 0.1);
		if (dt > 0)
			g_physicsAge = 0;
		const bool testing = g_testLeft > 0;
		const double intensity = testing && Intensity() == 0 ? 1 : Intensity();
		if (dTime > 0.1)
		{
			g_pushed = g_checking.wrote = false;
			g_checking.free = 0;
		}
		if (dt <= 0 || *Idle() || intensity <= 0)
		{
			g_pushed = false;
			if (!g_paused)
				g_gusts.Stop();
			if (g_checking.axis < AXES)
				RestartAxis();
			return;
		}
		const double sent = Shake(g_aircraft, g_edr, intensity, dt);
		g_sentPeak = std::max(g_sentPeak, fabs(sent));
		g_lastSent = sent;
		if (testing && g_checking.axis == AXES)
			g_testLeft = std::max(0.0, g_testLeft - dt);
	}

	MSFS_CALLBACK void module_late_update(float dTime)
	{
		const double dt = Clamp(dTime, 0, 0.1);
		ReadAircraft();
		const Aircraft& a = g_aircraft;
		g_physicsAge += dt;
		LogTest(dt);

		g_second += Clamp(dTime, 0, 1);
		g_fetchWait -= Clamp(dTime, 0, 1);
		g_aheadWait -= Clamp(dTime, 0, 1);
		if (g_requesting && (g_requestAge += Clamp(dTime, 0, 1)) > FETCH_TIMEOUT_S)
		{
			fsNetworkHttpCancelRequest(g_request);
			FetchFailed("The weather service took too long");
		}

		Causes causes;
		if (g_flying)
		{
			ChooseTime();
			TidyBoxes(a.lat, a.lon, g_weatherTime);
			bool fits = Inside(g_weather, a.lat, a.lon, g_weatherTime);
			if (!fits)
				if (const Weather* ready = Downloaded(a.lat, a.lon, g_weatherTime))
				{
					g_weather = *ready;
					fits = true;
				}
			if (g_on && !fits && g_requesting && g_forAhead)
			{
				fsNetworkHttpCancelRequest(g_request);
				g_requesting = false;
			}
			if (g_on && !fits && !g_requesting && g_fetchWait <= 0)
				Fetch(a.lat, a.lon, g_weatherTime);
			if (g_weather.source && !fits
				&& (fabs(a.lat - g_weather.lat0) > 2 || fabs(WrapLon(a.lon - g_weather.lon0)) > 4 || fabs(g_weatherTime - g_weather.hour) > 3 * 3600))
				g_weather = Weather();
			if (g_weather.source)
			{
				const Local local = LocalWeather(g_weather, a.lat, a.lon, g_weatherTime);
				CompareWind(local.column, dt);
				causes = Diagnose(local, a.alt, a.agl);
				causes.shear *= Patchiness(a, g_weatherTime);
				causes.cloud = CloudEdr(a, local.column.cape);
			}
		}
		g_causes = causes;

		const bool testing = g_testLeft > 0;
		const double target = !g_flying || a.onGround ? 0 : testing ? g_test->edr : causes.Total();
		g_edr += (Clamp(target, 0, 0.6) - g_edr) * (1 - exp(-dt / (testing ? 1.0 : 3.0)));

		if (g_flying && !a.onGround && !g_paused)
			g_feltPeak = std::max(g_feltPeak, fabs(a.g - 1));

		MeasureSimWind(dt);
		UpdateRadar(dt);

		g_frames++;
		if (g_second >= 1)
		{
			g_fps = g_frames / g_second;
			g_frames = 0;
			const double seconds = g_second;
			g_second = 0;
			EverySecond(seconds);
		}
	}

	MSFS_CALLBACK void module_deinit(void)
	{
		if (g_requesting)
			fsNetworkHttpCancelRequest(g_request);
		g_requesting = false;
		fsCommBusUnregisterAll();
		if (g_simConnect)
			SimConnect_Close(g_simConnect);
		g_simConnect = 0;
	}
}
